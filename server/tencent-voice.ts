/**
 * Tencent Cloud voice adapters: SentenceRecognition (ASR) and TextToVoice (TTS).
 *
 * Both use the API 3.0 TC3-HMAC-SHA256 signature. The signature depends on the
 * exact host, action and JSON body, so this module owns the whole request
 * instead of reusing an OpenAI-style client. SentenceRecognition takes base64
 * audio in the body (SourceType=1); TextToVoice returns base64 audio. Replies
 * longer than the vendor limit are split and the MP3 chunks are concatenated.
 */

import { createHash, createHmac, randomUUID } from "node:crypto";

import { splitSpeechText } from "./voice-text.js";

export const TENCENT_ASR_HOST = "asr.tencentcloudapi.com";
export const TENCENT_ASR_VERSION = "2019-06-14";
export const TENCENT_TTS_HOST = "tts.tencentcloudapi.com";
export const TENCENT_TTS_VERSION = "2019-08-23";
export const TENCENT_DEFAULT_ASR_MODEL = "16k_zh";
export const TENCENT_DEFAULT_VOICE = "1001";

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_BASE64_ASR_BYTES = 3 * 1024 * 1024;
const MAX_TTS_CHARS = 140;

export class TencentVoiceError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
    this.name = "TencentVoiceError";
  }
}

export interface TencentCredentials {
  secretId: string;
  secretKey: string;
}

export interface TencentAsrOptions {
  credentials: TencentCredentials;
  /** EngSerViceType, e.g. "16k_zh". */
  model?: string;
  endpoint?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface TencentTtsOptions {
  credentials: TencentCredentials;
  /** Dummy model id; Tencent TTS selects a VoiceType, not a model. */
  model?: string;
  /** VoiceType, e.g. "1001". */
  voice: string;
  /** 0.5-2.0; mapped to Tencent's -2..6 scale. */
  speed?: number;
  endpoint?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function timeoutSignal(signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac("sha256", key).update(value, "utf8").digest();
}

/** Build the TC3 Authorization header for a JSON POST. Exported for tests. */
export function tencentAuthorization(input: {
  secretId: string;
  secretKey: string;
  host: string;
  service: string;
  action: string;
  body: string;
  timestamp?: number;
}): { authorization: string; timestamp: number } {
  const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const contentType = "application/json; charset=utf-8";
  const signedHeaders = "content-type;host;x-tc-action";
  const canonicalHeaders = `content-type:${contentType}\nhost:${input.host}\nx-tc-action:${input.action.toLowerCase()}\n`;
  const canonicalRequest = [
    "POST",
    "/",
    "",
    canonicalHeaders,
    signedHeaders,
    sha256Hex(input.body),
  ].join("\n");
  const scope = `${date}/${input.service}/tc3_request`;
  const stringToSign = [
    "TC3-HMAC-SHA256",
    String(timestamp),
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmac(`TC3${input.secretKey}`, date);
  const kService = hmac(kDate, input.service);
  const kSigning = hmac(kService, "tc3_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  return {
    authorization: `TC3-HMAC-SHA256 Credential=${input.secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    timestamp,
  };
}

async function callTencent<T extends Record<string, unknown>>(input: {
  host: string;
  service: string;
  action: string;
  version: string;
  payload: Record<string, unknown>;
  credentials: TencentCredentials;
  endpoint?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<T> {
  const { secretId, secretKey } = input.credentials;
  if (!secretId.trim() || !secretKey.trim()) {
    throw new TencentVoiceError(`缺少腾讯云的 SecretId 或 SecretKey。`, 400);
  }
  const body = JSON.stringify(input.payload);
  const { authorization, timestamp } = tencentAuthorization({
    secretId,
    secretKey,
    host: input.host,
    service: input.service,
    action: input.action,
    body,
  });
  const url = input.endpoint?.trim() ? input.endpoint.trim() : `https://${input.host}`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json; charset=utf-8",
        "X-TC-Action": input.action,
        "X-TC-Version": input.version,
        "X-TC-Timestamp": String(timestamp),
      },
      body,
      signal: timeoutSignal(input.signal, input.timeoutMs),
    });
  } catch (error) {
    if ((error as Error).name === "TimeoutError") throw new TencentVoiceError("腾讯云请求超时，请稍后再试。", 504);
    if ((error as Error).name === "AbortError") throw new TencentVoiceError("请求已取消。", 499);
    throw new TencentVoiceError(`无法连接腾讯云（${(error as Error).message}）。`, 502);
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new TencentVoiceError(`腾讯云返回 ${response.status}${detail ? `（${detail.slice(0, 160)}）` : ""}`, 502);
  }

  const json = await response.json() as { Response?: T & { Error?: { Code?: string; Message?: string } } };
  const result = json.Response;
  if (!result) throw new TencentVoiceError("腾讯云返回了无法解析的数据。", 502);
  const error = result.Error;
  if (error) {
    const code = error.Code ?? "";
    const hint = code.includes("AuthFailure") || code.includes("Unauthorized")
      ? "（SecretId/SecretKey 无效或没有权限）"
      : code.includes("Arrears")
        ? "（账号欠费）"
        : code.includes("LimitExceeded")
          ? "（请求过于频繁或额度不足）"
          : "";
    throw new TencentVoiceError(`腾讯云失败：${error.Message ?? code}${hint}`, 502);
  }
  return result;
}

function audioFormat(mimeType: string): string {
  const type = mimeType.split(";")[0].trim().toLowerCase();
  if (type.includes("wav")) return "wav";
  if (type.includes("mpeg") || type.includes("mp3")) return "mp3";
  if (type.includes("mp4") || type.includes("m4a")) return "m4a";
  if (type.includes("aac")) return "aac";
  if (type.includes("amr")) return "amr";
  if (type.includes("ogg")) return "ogg-opus";
  if (type.includes("pcm")) return "pcm";
  return "wav";
}

/** Transcribe one utterance through Tencent SentenceRecognition. */
export async function transcribeTencent(
  audio: Buffer,
  mimeType: string,
  options: TencentAsrOptions,
): Promise<string> {
  const encoded = audio.toString("base64");
  if (encoded.length > MAX_BASE64_ASR_BYTES) {
    throw new TencentVoiceError("录音太长，腾讯云一句话识别要求 base64 后不超过 3 MB，请分段说。", 413);
  }
  const result = await callTencent<{ Result?: unknown; AudioDuration?: unknown }>({
    host: TENCENT_ASR_HOST,
    service: "asr",
    action: "SentenceRecognition",
    version: TENCENT_ASR_VERSION,
    endpoint: options.endpoint,
    credentials: options.credentials,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    payload: {
      EngSerViceType: options.model?.trim() || TENCENT_DEFAULT_ASR_MODEL,
      SourceType: 1,
      VoiceFormat: audioFormat(mimeType),
      Data: encoded,
      DataLen: audio.length,
    },
  });
  return typeof result.Result === "string" ? result.Result.trim() : "";
}

function speedValue(speed?: number): number | undefined {
  if (speed === undefined) return undefined;
  // Tencent uses 0 = 1.0x and 6 = 2.5x, i.e. factor = 1 + value / 4.
  const value = Math.round((speed - 1) * 4);
  return Math.max(-2, Math.min(6, value));
}

/** Synthesize one reply through Tencent TextToVoice. */
export async function synthesizeTencent(
  text: string,
  options: TencentTtsOptions,
): Promise<{ audio: Buffer; mimeType: string }> {
  const voice = options.voice.trim();
  const voiceType = Number(voice);
  if (!Number.isInteger(voiceType) || voiceType <= 0) {
    throw new TencentVoiceError("腾讯云音色必须是数字 VoiceType，例如 1001。", 400);
  }
  const chunks = splitSpeechText(text, MAX_TTS_CHARS);
  if (!chunks.length) throw new TencentVoiceError("没有可以朗读的文字。", 400);

  const buffers: Buffer[] = [];
  for (const chunk of chunks) {
    const result = await callTencent<{ Audio?: unknown }>({
      host: TENCENT_TTS_HOST,
      service: "tts",
      action: "TextToVoice",
      version: TENCENT_TTS_VERSION,
      endpoint: options.endpoint,
      credentials: options.credentials,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      payload: {
        Text: chunk,
        SessionId: randomUUID(),
        VoiceType: voiceType,
        Codec: "mp3",
        SampleRate: 16_000,
        PrimaryLanguage: /^[\x00-\x7F]+$/.test(chunk) ? 2 : 1,
        ...(options.speed !== undefined ? { Speed: speedValue(options.speed) } : {}),
      },
    });
    if (typeof result.Audio !== "string" || !result.Audio) {
      throw new TencentVoiceError("语音合成失败：腾讯云没有返回音频。", 502);
    }
    const audio = Buffer.from(result.Audio, "base64");
    if (!audio.length) throw new TencentVoiceError("语音合成失败：腾讯云返回的音频为空。", 502);
    buffers.push(audio);
  }
  return { audio: Buffer.concat(buffers), mimeType: "audio/mpeg" };
}
