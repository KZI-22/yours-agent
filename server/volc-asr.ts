/**
 * Volcengine Seed-ASR (SAUC) adapter for whole-utterance transcription.
 *
 * Volc's speech service does not expose the OpenAI audio API. It speaks a
 * WebSocket protocol: gzip-compressed JSON/PCM frames with `X-Api-*` handshake
 * headers. This module keeps that wire format isolated from `voice.ts`, which
 * only needs "audio in, text out". We use the nostream (U) endpoint because the
 * browser already records one utterance and the rest of Yours is a batch
 * pipeline; partial results would need a streaming UI we do not have.
 */

import { randomUUID } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";

import WebSocket from "ws";

export const VOLC_ASR_ENDPOINT = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream";
export const VOLC_DEFAULT_RESOURCE_ID = "volc.seedasr.sauc.duration";

const REQUEST_TIMEOUT_MS = 60_000;
const AUDIO_CHUNK_BYTES = 32_000;
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

const LANGUAGE_TAGS: Record<string, string> = {
  zh: "zh-CN",
  en: "en-US",
  ja: "ja-JP",
  ko: "ko-KR",
  yue: "yue-CN",
};

/** A failure that already carries the HTTP status the API route should use. */
export class VolcAsrError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
    this.name = "VolcAsrError";
  }
}

export interface VolcAsrOptions {
  apiKey: string;
  model?: string;
  endpoint?: string;
  resourceId?: string;
  /** ISO-639-1 code from the settings dialog, e.g. "zh"; absent means auto. */
  language?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface VolcServerFrame {
  payload: Record<string, unknown>;
  isLast: boolean;
}

/**
 * Convert the recorder's WAV into the PCM the vendor expects. The browser
 * always sends 16 kHz mono, but accepting other PCM WAVs keeps the raw
 * `/api/voice/transcribe` route usable from other clients; resampling is a
 * cheap linear interpolation, not a high-quality resampler.
 */
export function wavToPcm16kMono(audio: Buffer): Buffer {
  if (
    audio.length < 12 ||
    audio.toString("ascii", 0, 4) !== "RIFF" ||
    audio.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new VolcAsrError("火山语音识别只接受 WAV 录音（16 位 PCM）。", 400);
  }

  let offset = 12;
  let format: { kind: number; channels: number; sampleRate: number; bits: number } | null = null;
  let data: Buffer | null = null;
  while (offset + 8 <= audio.length) {
    const id = audio.toString("ascii", offset, offset + 4);
    const size = audio.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = Math.min(audio.length, start + size);
    if (id === "fmt " && size >= 16) {
      format = {
        kind: audio.readUInt16LE(start),
        channels: audio.readUInt16LE(start + 2),
        sampleRate: audio.readUInt32LE(start + 4),
        bits: audio.readUInt16LE(start + 14),
      };
    } else if (id === "data") {
      data = audio.subarray(start, end);
    }
    offset = start + size + (size % 2);
  }

  if (!format || !data) throw new VolcAsrError("WAV 文件缺少格式或音频数据。", 400);
  if (format.kind !== 1 || format.bits !== 16 || (format.channels !== 1 && format.channels !== 2)) {
    throw new VolcAsrError("火山语音识别需要 16 位 PCM 的 WAV（单声道或双声道）。", 400);
  }

  const frames = Math.floor(data.length / (2 * format.channels));
  if (frames === 0) throw new VolcAsrError("没有录到声音。", 400);
  const mono = new Int16Array(frames);
  for (let i = 0; i < frames; i += 1) {
    if (format.channels === 1) {
      mono[i] = data.readInt16LE(i * 2);
    } else {
      mono[i] = Math.round((data.readInt16LE(i * 4) + data.readInt16LE(i * 4 + 2)) / 2);
    }
  }

  if (format.sampleRate === 16_000) {
    return Buffer.from(mono.buffer, mono.byteOffset, mono.byteLength);
  }
  const targetFrames = Math.max(1, Math.round((frames * 16_000) / format.sampleRate));
  const output = Buffer.alloc(targetFrames * 2);
  const ratio = format.sampleRate / 16_000;
  for (let i = 0; i < targetFrames; i += 1) {
    const position = i * ratio;
    const left = Math.min(frames - 1, Math.floor(position));
    const right = Math.min(frames - 1, left + 1);
    const sample = mono[left] + (mono[right] - mono[left]) * (position - left);
    output.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample))), i * 2);
  }
  return output;
}

function header(messageType: number, flags: number, serialization: number, compression: number): Buffer {
  return Buffer.from([0x11, (messageType << 4) | flags, (serialization << 4) | compression, 0]);
}

function lengthPrefixed(body: Buffer): Buffer {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([size, body]);
}

/** One full client request: gzip JSON, message type 1. */
export function packVolcFullRequest(payload: Record<string, unknown>): Buffer {
  const body = gzipSync(Buffer.from(JSON.stringify(payload)));
  return Buffer.concat([header(0x01, 0x00, 0x01, 0x01), lengthPrefixed(body)]);
}

/** One audio packet: gzip PCM, message type 2; `last` marks the final packet. */
export function packVolcAudio(pcm: Buffer, last = false): Buffer {
  const body = gzipSync(pcm);
  return Buffer.concat([header(0x02, last ? 0x02 : 0x00, 0x00, 0x01), lengthPrefixed(body)]);
}

/** Decode a SAUC server frame; exported so tests can exercise the wire format. */
export function parseVolcServerFrame(data: Buffer): VolcServerFrame {
  if (data.length < 8) throw new VolcAsrError("火山语音识别返回了无法解析的数据。", 502);
  const headerSize = (data[0] & 0x0f) * 4;
  const messageType = data[1] >> 4;
  const flags = data[1] & 0x0f;
  const serialization = data[2] >> 4;
  const compression = data[2] & 0x0f;
  let offset = headerSize;
  let sequence: number | null = null;
  if (flags === 0x01 || flags === 0x03) {
    if (offset + 4 > data.length) throw new VolcAsrError("火山语音识别返回了无法解析的数据。", 502);
    sequence = data.readInt32BE(offset);
    offset += 4;
  }
  if (messageType === 0x0f) {
    return { payload: { error: "upstream ASR error" }, isLast: true };
  }
  if (offset + 4 > data.length) throw new VolcAsrError("火山语音识别返回了无法解析的数据。", 502);
  const size = data.readUInt32BE(offset);
  const start = offset + 4;
  const end = Math.min(data.length, start + size);
  let raw = data.subarray(start, end);
  if (compression === 0x01) {
    try {
      raw = gunzipSync(raw);
    } catch {
      throw new VolcAsrError("火山语音识别返回的音频数据无法解压。", 502);
    }
  }
  let payload: Record<string, unknown> = {};
  if (serialization === 0x01 && raw.length) {
    try {
      const parsed: unknown = JSON.parse(raw.toString("utf8"));
      if (parsed && typeof parsed === "object") payload = parsed as Record<string, unknown>;
    } catch {
      payload = {};
    }
  }
  const isLast =
    flags === 0x02 ||
    flags === 0x03 ||
    (sequence !== null && sequence < 0) ||
    payload.is_last_package === true;
  return { payload, isLast };
}

function languageTag(language?: string): string | undefined {
  const value = language?.trim();
  if (!value || value.toLowerCase() === "auto") return undefined;
  return LANGUAGE_TAGS[value.toLowerCase()] ?? value;
}

function buildRequest(model: string, language?: string): Record<string, unknown> {
  const tag = languageTag(language);
  return {
    user: { uid: "yours", platform: "web" },
    audio: { format: "pcm", rate: 16_000, bits: 16, channel: 1, ...(tag ? { language: tag } : {}) },
    request: {
      model_name: model || "bigmodel",
      enable_itn: true,
      enable_punc: true,
      enable_ddc: false,
      show_utterances: true,
    },
  };
}

function utteranceText(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  if (typeof record.text === "string") return record.text;
  const utterances = Array.isArray(record.utterances) ? record.utterances : [];
  return utterances.map((item) => {
    if (!item || typeof item !== "object") return "";
    const text = (item as Record<string, unknown>).text;
    return typeof text === "string" ? text : "";
  }).join("");
}

function resultText(payload: Record<string, unknown>): string {
  const result = payload.result;
  if (Array.isArray(result)) return result.map(utteranceText).join("");
  if (result && typeof result === "object") return utteranceText(result);
  return typeof payload.text === "string" ? payload.text : "";
}

/** Transcribe one WAV utterance through Volc's SAUC WebSocket. */
export async function transcribeVolc(audio: Buffer, options: VolcAsrOptions): Promise<string> {
  const apiKey = options.apiKey.trim();
  if (!apiKey) throw new VolcAsrError("缺少火山语音识别的 API Key。", 400);
  const pcm = wavToPcm16kMono(audio);
  const endpoint = options.endpoint?.trim() || VOLC_ASR_ENDPOINT;
  const resourceId = options.resourceId?.trim() || VOLC_DEFAULT_RESOURCE_ID;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  const socket = new WebSocket(endpoint, {
    headers: {
      "X-Api-Key": apiKey,
      "X-Api-Resource-Id": resourceId,
      "X-Api-Request-Id": randomUUID(),
      "X-Api-Connect-Id": randomUUID(),
      "X-Api-Sequence": "-1",
    },
    handshakeTimeout: Math.min(timeoutMs, 15_000),
    maxPayload: MAX_PAYLOAD_BYTES,
  });

  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    let opened = false;
    let latest = "";
    const timer = setTimeout(() => fail(new VolcAsrError("火山语音识别超时，请稍后再试。", 504)), timeoutMs);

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
    const succeed = (text: string) => finish(() => resolve(text.trim()));
    const onAbort = () => fail(new VolcAsrError("语音识别已取消。", 499));

    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    socket.on("open", () => {
      opened = true;
      socket.send(packVolcFullRequest(buildRequest(options.model ?? "bigmodel", options.language)));
      for (let offset = 0; offset < pcm.length; offset += AUDIO_CHUNK_BYTES) {
        socket.send(packVolcAudio(pcm.subarray(offset, Math.min(pcm.length, offset + AUDIO_CHUNK_BYTES))));
      }
      socket.send(packVolcAudio(Buffer.alloc(0), true));
    });

    socket.on("message", (data) => {
      let frame: VolcServerFrame;
      try {
        frame = parseVolcServerFrame(Buffer.from(data));
      } catch (error) {
        fail(error instanceof Error ? error : new VolcAsrError("火山语音识别返回了无法解析的数据。", 502));
        return;
      }
      const error = frame.payload.error;
      if (error) {
        fail(new VolcAsrError(`火山语音识别失败：${String(error)}`, 502));
        return;
      }
      const text = resultText(frame.payload);
      if (text) latest = text;
      if (frame.isLast) succeed(latest);
    });

    socket.on("unexpected-response", (_request, response) => {
      const status = response.statusCode ?? 0;
      const message = status === 401 || status === 403
        ? "火山语音识别的 Key 无效或没有权限。"
        : status === 404
          ? "火山语音识别接口不存在，请检查识别端点。"
          : `火山语音识别失败：厂商返回 ${status || "未知状态"}。`;
      fail(new VolcAsrError(message, 502));
    });

    socket.on("error", (error) => {
      fail(new VolcAsrError(`无法连接火山语音识别服务（${error.message}）。`, 502));
    });

    socket.on("close", () => {
      if (settled) return;
      if (latest) succeed(latest);
      else fail(new VolcAsrError(opened ? "火山语音识别连接提前关闭。" : "无法连接火山语音识别服务。", 502));
    });
  });
}
