/**
 * iFlytek (讯飞) voice adapters: streaming IAT (ASR) and online TTS.
 *
 * Both services are WebSocket-only and use the same handshake signature:
 * HMAC-SHA256 over `host`, `date` and the request line, base64-encoded into the
 * `authorization` query parameter. IAT consumes 16 kHz mono PCM chunks with
 * status 0/1/2; TTS sends the whole text once and concatenates base64 audio
 * chunks until `data.status == 2`. MP3 output (`aue: "lame"`) keeps the same
 * MIME contract as the other vendors.
 */

import { createHmac } from "node:crypto";

import WebSocket from "ws";

import { splitSpeechText } from "./voice-text.js";
import { wavToPcm16kMono } from "./volc-asr.js";

export const IFLYTEK_IAT_HOST = "iat-api.xfyun.cn";
export const IFLYTEK_IAT_PATH = "/v2/iat";
export const IFLYTEK_TTS_HOST = "tts-api.xfyun.cn";
export const IFLYTEK_TTS_PATH = "/v2/tts";
export const IFLYTEK_DEFAULT_VOICE = "xiaoyan";

const REQUEST_TIMEOUT_MS = 60_000;
const AUDIO_CHUNK_BYTES = 1_280;
const CHUNK_INTERVAL_MS = 40;
const MAX_TTS_CHARS = 2_000;
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

export class IflytekVoiceError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
    this.name = "IflytekVoiceError";
  }
}

export interface IflytekCredentials {
  appId: string;
  apiKey: string;
  apiSecret: string;
}

export interface IflytekAsrOptions {
  credentials: IflytekCredentials;
  /** Dummy model id; IAT uses `domain: "iat"`. */
  model?: string;
  language?: string;
  endpoint?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface IflytekTtsOptions {
  credentials: IflytekCredentials;
  /** Dummy model id; TTS selects a `vcn` voice, not a model. */
  model?: string;
  voice: string;
  /** 0.5-2.0; mapped to iFlytek's 0..100 scale. */
  speed?: number;
  endpoint?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Build the signed WebSocket URL. Exported for tests. */
export function iflytekAuthUrl(input: {
  host: string;
  path: string;
  apiKey: string;
  apiSecret: string;
  date?: string;
}): string {
  const date = input.date ?? new Date().toUTCString();
  const origin = `host: ${input.host}\ndate: ${date}\nGET ${input.path} HTTP/1.1`;
  const signature = createHmac("sha256", input.apiSecret).update(origin, "utf8").digest("base64");
  const authorization = Buffer.from(
    `api_key="${input.apiKey}", algorithm="hmac-sha256", headers="host date request-line", signature="${signature}"`,
    "utf8",
  ).toString("base64");
  const query = new URLSearchParams({ host: input.host, date, authorization });
  return `wss://${input.host}${input.path}?${query.toString()}`;
}

function timeoutSignal(signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function rawToBuffer(data: Buffer): Buffer {
  return Buffer.isBuffer(data) ? data : Buffer.from(data as unknown as Uint8Array);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function businessFor(language?: string): Record<string, string> {
  switch (language) {
    case "en": return { language: "en_us", domain: "iat", accent: "mandarin" };
    case "ja": return { language: "ja_jp", domain: "iat", accent: "mandarin" };
    case "ko": return { language: "ko_kr", domain: "iat", accent: "mandarin" };
    case "yue": return { language: "zh_cn", domain: "iat", accent: "cantonese" };
    default: return { language: "zh_cn", domain: "iat", accent: "mandarin" };
  }
}

function checkCredentials(credentials: IflytekCredentials): void {
  if (!credentials.appId.trim() || !credentials.apiKey.trim() || !credentials.apiSecret.trim()) {
    throw new IflytekVoiceError("缺少讯飞的 APPID、APIKey 或 APISecret。", 400);
  }
}

/** Transcribe one utterance through iFlytek IAT. */
export async function transcribeIflytek(
  audio: Buffer,
  _mimeType: string,
  options: IflytekAsrOptions,
): Promise<string> {
  checkCredentials(options.credentials);
  let pcm: Buffer;
  try {
    pcm = wavToPcm16kMono(audio);
  } catch {
    throw new IflytekVoiceError("讯飞语音识别只接受 WAV 录音（16 位 PCM）。", 400);
  }
  if (pcm.length / 32_000 > 59) {
    throw new IflytekVoiceError("录音太长，讯飞语音听写最长 60 秒，请分段说。", 413);
  }

  const url = options.endpoint?.trim() || iflytekAuthUrl({
    host: IFLYTEK_IAT_HOST,
    path: IFLYTEK_IAT_PATH,
    apiKey: options.credentials.apiKey.trim(),
    apiSecret: options.credentials.apiSecret.trim(),
  });
  const format = "audio/L16;rate=16000";
  const encoding = "raw";
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < pcm.length; offset += AUDIO_CHUNK_BYTES) {
    chunks.push(pcm.subarray(offset, Math.min(pcm.length, offset + AUDIO_CHUNK_BYTES)));
  }
  if (!chunks.length) chunks.push(Buffer.alloc(0));

  const socket = new WebSocket(url, {
    handshakeTimeout: Math.min(options.timeoutMs ?? REQUEST_TIMEOUT_MS, 15_000),
    maxPayload: MAX_PAYLOAD_BYTES,
  });

  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    let opened = false;
    let text = "";
    const timer = setTimeout(() => fail(new IflytekVoiceError("讯飞语音识别超时，请稍后再试。", 504)), options.timeoutMs ?? REQUEST_TIMEOUT_MS);

    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      try {
        socket.close();
      } catch {
        // already closed
      }
      callback();
    };
    const fail = (error: Error) => finish(() => reject(error));
    const succeed = () => finish(() => resolve(text.trim()));
    const onAbort = () => fail(new IflytekVoiceError("语音识别已取消。", 499));

    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    socket.on("open", async () => {
      opened = true;
      try {
        const first = chunks.shift() ?? Buffer.alloc(0);
        socket.send(JSON.stringify({
          common: { app_id: options.credentials.appId.trim() },
          business: businessFor(options.language),
          data: { status: 0, format, encoding, audio: first.toString("base64") },
        }));
        for (const chunk of chunks) {
          await delay(CHUNK_INTERVAL_MS);
          if (settled) return;
          socket.send(JSON.stringify({
            data: { status: 1, format, encoding, audio: chunk.toString("base64") },
          }));
        }
        await delay(CHUNK_INTERVAL_MS);
        if (settled) return;
        socket.send(JSON.stringify({ data: { status: 2, format, encoding, audio: "" } }));
      } catch (error) {
        fail(new IflytekVoiceError(`讯飞语音识别发送失败（${(error as Error).message}）。`, 502));
      }
    });

    socket.on("message", (data) => {
      let frame: { code?: unknown; message?: unknown; data?: { status?: unknown; result?: { ws?: unknown } } };
      try {
        frame = JSON.parse(rawToBuffer(data).toString("utf8"));
      } catch {
        return;
      }
      if (frame.code !== 0) {
        const message = typeof frame.message === "string" ? frame.message : `错误码 ${String(frame.code)}`;
        const hint = String(frame.code) === "11200" ? "（音色未授权或已过期）" : "";
        fail(new IflytekVoiceError(`讯飞语音识别失败：${message}${hint}`, 502));
        return;
      }
      if (Array.isArray(frame.data?.result?.ws)) {
        for (const segment of frame.data.result.ws as { cw?: { w?: unknown }[] }[]) {
          if (!Array.isArray(segment?.cw)) continue;
          for (const word of segment.cw) {
            if (typeof word?.w === "string") text += word.w;
          }
        }
      }
      if (frame.data?.status === 2) succeed();
    });

    socket.on("error", (error) => {
      fail(new IflytekVoiceError(`无法连接讯飞语音识别（${error.message}）。`, 502));
    });

    socket.on("close", () => {
      if (settled) return;
      if (text) succeed();
      else fail(new IflytekVoiceError(opened ? "讯飞语音识别连接提前关闭。" : "无法连接讯飞语音识别服务。", 502));
    });
  });
}

function speedValue(speed?: number): number {
  const value = Math.round(50 * (speed ?? 1));
  return Math.max(0, Math.min(100, value));
}

async function synthesizeChunk(text: string, options: IflytekTtsOptions): Promise<Buffer> {
  const url = options.endpoint?.trim() || iflytekAuthUrl({
    host: IFLYTEK_TTS_HOST,
    path: IFLYTEK_TTS_PATH,
    apiKey: options.credentials.apiKey.trim(),
    apiSecret: options.credentials.apiSecret.trim(),
  });
  const socket = new WebSocket(url, {
    handshakeTimeout: Math.min(options.timeoutMs ?? REQUEST_TIMEOUT_MS, 15_000),
    maxPayload: MAX_PAYLOAD_BYTES,
  });

  return await new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    let opened = false;
    const buffers: Buffer[] = [];
    const timer = setTimeout(() => fail(new IflytekVoiceError("讯飞语音合成超时，请稍后再试。", 504)), options.timeoutMs ?? REQUEST_TIMEOUT_MS);

    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      try {
        socket.close();
      } catch {
        // already closed
      }
      callback();
    };
    const fail = (error: Error) => finish(() => reject(error));
    const succeed = () => finish(() => resolve(Buffer.concat(buffers)));
    const onAbort = () => fail(new IflytekVoiceError("语音合成已取消。", 499));

    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    socket.on("open", () => {
      opened = true;
      socket.send(JSON.stringify({
        common: { app_id: options.credentials.appId.trim() },
        business: {
          aue: "lame",
          sfl: 1,
          vcn: options.voice.trim() || IFLYTEK_DEFAULT_VOICE,
          speed: speedValue(options.speed),
          volume: 50,
          pitch: 50,
          tte: "UTF8",
        },
        data: { status: 2, text: Buffer.from(text, "utf8").toString("base64") },
      }));
    });

    socket.on("message", (data) => {
      let frame: { code?: unknown; message?: unknown; data?: { status?: unknown; audio?: unknown } };
      try {
        frame = JSON.parse(rawToBuffer(data).toString("utf8"));
      } catch {
        return;
      }
      if (frame.code !== 0) {
        const message = typeof frame.message === "string" ? frame.message : `错误码 ${String(frame.code)}`;
        const hint = String(frame.code) === "11200" ? "（音色未授权或已过期）" : "";
        fail(new IflytekVoiceError(`讯飞语音合成失败：${message}${hint}`, 502));
        return;
      }
      if (typeof frame.data?.audio === "string" && frame.data.audio) {
        buffers.push(Buffer.from(frame.data.audio, "base64"));
      }
      if (frame.data?.status === 2) succeed();
    });

    socket.on("error", (error) => {
      fail(new IflytekVoiceError(`无法连接讯飞语音合成（${error.message}）。`, 502));
    });

    socket.on("close", () => {
      if (settled) return;
      if (buffers.length) succeed();
      else fail(new IflytekVoiceError(opened ? "讯飞语音合成连接提前关闭。" : "无法连接讯飞语音合成服务。", 502));
    });
  });
}

/** Synthesize one reply through iFlytek online TTS. */
export async function synthesizeIflytek(
  text: string,
  options: IflytekTtsOptions,
): Promise<{ audio: Buffer; mimeType: string }> {
  checkCredentials(options.credentials);
  const chunks = splitSpeechText(text, MAX_TTS_CHARS);
  if (!chunks.length) throw new IflytekVoiceError("没有可以朗读的文字。", 400);
  const buffers: Buffer[] = [];
  for (const chunk of chunks) buffers.push(await synthesizeChunk(chunk, options));
  const audio = Buffer.concat(buffers);
  if (!audio.length) throw new IflytekVoiceError("语音合成失败：讯飞没有返回音频。", 502);
  return { audio, mimeType: "audio/mpeg" };
}
