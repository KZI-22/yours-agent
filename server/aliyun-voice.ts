/**
 * Alibaba Cloud Model Studio (DashScope) voice adapters.
 *
 * Qwen-ASR has no OpenAI `/audio/transcriptions` endpoint: it accepts an
 * `input_audio` content block on the OpenAI-compatible chat endpoint. TTS
 * (CosyVoice / Qwen-Audio-TTS) is a JSON POST that returns either base64 audio
 * or a temporary URL; this module downloads the URL immediately so callers
 * keep the "audio in, audio out" contract.
 *
 * The 2026 documentation uses workspace-specific hosts. Older DashScope hosts
 * still accept the same paths, so the workspace id is optional and the
 * default base URL stays `https://dashscope.aliyuncs.com`.
 */

import { randomUUID } from "node:crypto";

export const ALIYUN_DEFAULT_BASE = "https://dashscope.aliyuncs.com";
export const ALIYUN_ASR_MODEL = "qwen3-asr-flash";
export const ALIYUN_TTS_MODEL = "cosyvoice-v3-flash";

const REQUEST_TIMEOUT_MS = 60_000;
/** Qwen-ASR rejects base64 input larger than 10 MB. */
const MAX_ENCODED_BYTES = 10 * 1024 * 1024;

export class AliyunVoiceError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
    this.name = "AliyunVoiceError";
  }
}

export interface AliyunVoiceCredentials {
  apiKey: string;
  /** Optional business-space id; absent uses the default DashScope host. */
  workspaceId?: string;
}

export interface AliyunAsrOptions {
  credentials: AliyunVoiceCredentials;
  model?: string;
  /** ISO-639-1 code such as "zh"; absent means auto-detect. */
  language?: string;
  endpoint?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface AliyunTtsOptions {
  credentials: AliyunVoiceCredentials;
  model?: string;
  voice: string;
  /** 0.5-2.0; absent means the vendor default. */
  speed?: number;
  endpoint?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function timeoutSignal(signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function baseUrl(credentials: AliyunVoiceCredentials, endpoint?: string): string {
  const explicit = endpoint?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const workspace = credentials.workspaceId?.trim();
  return workspace
    ? `https://${workspace}.cn-beijing.maas.aliyuncs.com`
    : ALIYUN_DEFAULT_BASE;
}

function failure(response: Response, detail: string, action: string): AliyunVoiceError {
  const reason = response.status === 401 || response.status === 403
    ? "Key 无效或没有权限"
    : response.status === 404
      ? "接口或模型不存在，请检查业务空间 ID"
      : response.status === 429
        ? "请求过于频繁或额度不足"
        : `厂商返回 ${response.status}`;
  return new AliyunVoiceError(`${action}失败：${reason}${detail ? `（${detail.trim().slice(0, 160)}）` : ""}`, 502);
}

async function errorDetail(response: Response): Promise<string> {
  try {
    const raw = await response.text();
    try {
      const body = JSON.parse(raw) as { message?: unknown; code?: unknown; error?: { message?: unknown } };
      const message = body.message ?? body.error?.message ?? body.code;
      if (typeof message === "string") return message;
    } catch {
      // fall through to the raw body
    }
    return raw;
  } catch {
    return "";
  }
}

function networkError(error: unknown, action: string): AliyunVoiceError {
  if ((error as Error).name === "TimeoutError") return new AliyunVoiceError(`${action}超时，请稍后再试。`, 504);
  if ((error as Error).name === "AbortError") return new AliyunVoiceError(`${action}已取消。`, 499);
  return new AliyunVoiceError(`${action}失败：无法连接阿里云百炼（${(error as Error).message}）`, 502);
}

/** Transcribe one utterance through Qwen-ASR's OpenAI-compatible chat endpoint. */
export async function transcribeAliyun(
  audio: Buffer,
  mimeType: string,
  options: AliyunAsrOptions,
): Promise<string> {
  const apiKey = options.credentials.apiKey.trim();
  if (!apiKey) throw new AliyunVoiceError("缺少阿里云百炼的 API Key。", 400);
  const encoded = audio.toString("base64");
  if (encoded.length > MAX_ENCODED_BYTES) {
    throw new AliyunVoiceError("录音太长，阿里云语音识别要求编码后不超过 10 MB，请分段说。", 413);
  }

  const type = mimeType.split(";")[0].trim() || "audio/wav";
  const url = `${baseUrl(options.credentials, options.endpoint)}/compatible-mode/v1/chat/completions`;
  const body = {
    model: options.model?.trim() || ALIYUN_ASR_MODEL,
    messages: [{
      role: "user",
      content: [{
        type: "input_audio",
        input_audio: { data: `data:${type};base64,${encoded}` },
      }],
    }],
    ...(options.language ? { asr_options: { language: options.language } } : {}),
  };

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-Request-Id": randomUUID(),
      },
      body: JSON.stringify(body),
      signal: timeoutSignal(options.signal, options.timeoutMs),
    });
  } catch (error) {
    throw networkError(error, "语音识别");
  }
  if (!response.ok) throw failure(response, await errorDetail(response), "语音识别");

  const json = await response.json() as {
    choices?: { message?: { content?: unknown } }[];
  };
  const content = json.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((item) => (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string"
        ? (item as { text: string }).text
        : ""))
      .join("")
      .trim();
  }
  throw new AliyunVoiceError("语音识别失败：阿里云没有返回文本。", 502);
}

/** Synthesize one reply through CosyVoice / Qwen-Audio-TTS. */
export async function synthesizeAliyunTts(
  text: string,
  options: AliyunTtsOptions,
): Promise<{ audio: Buffer; mimeType: string }> {
  const apiKey = options.credentials.apiKey.trim();
  if (!apiKey) throw new AliyunVoiceError("缺少阿里云百炼的 API Key。", 400);
  const voice = options.voice.trim();
  if (!voice) throw new AliyunVoiceError("缺少阿里云语音合成的音色。", 400);

  const url = `${baseUrl(options.credentials, options.endpoint)}/api/v1/services/audio/tts/SpeechSynthesizer`;
  const body = {
    model: options.model?.trim() || ALIYUN_TTS_MODEL,
    input: {
      text,
      voice,
      format: "mp3",
      ...(options.speed ? { rate: options.speed } : {}),
    },
  };

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-Request-Id": randomUUID(),
      },
      body: JSON.stringify(body),
      signal: timeoutSignal(options.signal, options.timeoutMs),
    });
  } catch (error) {
    throw networkError(error, "语音合成");
  }
  if (!response.ok) throw failure(response, await errorDetail(response), "语音合成");

  const json = await response.json() as {
    output?: { audio?: { data?: unknown; url?: unknown } };
    message?: unknown;
  };
  const audio = json.output?.audio;
  if (typeof audio?.data === "string" && audio.data) {
    return { audio: Buffer.from(audio.data, "base64"), mimeType: "audio/mpeg" };
  }
  const audioUrl = audio?.url;
  if (typeof audioUrl !== "string" || !audioUrl) {
    const message = typeof json.message === "string" ? json.message : "厂商没有返回音频";
    throw new AliyunVoiceError(`语音合成失败：${message}。`, 502);
  }

  let download: Response;
  try {
    download = await fetch(audioUrl, { signal: timeoutSignal(options.signal, options.timeoutMs) });
  } catch (error) {
    throw networkError(error, "语音合成");
  }
  if (!download.ok) throw new AliyunVoiceError(`语音合成失败：下载音频返回 ${download.status}。`, 502);
  const buffer = Buffer.from(await download.arrayBuffer());
  if (!buffer.length) throw new AliyunVoiceError("语音合成失败：返回的音频为空。", 502);
  const type = download.headers.get("content-type")?.split(";")[0].trim();
  return {
    audio: buffer,
    mimeType: type?.startsWith("audio/") ? type : "audio/mpeg",
  };
}
