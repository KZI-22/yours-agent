/**
 * Baidu Cloud voice adapters: short-speech recognition and online TTS.
 *
 * Baidu uses an OAuth access token derived from the application's API Key and
 * Secret Key. The token is cached per credential pair until shortly before it
 * expires. ASR accepts base64 audio in JSON; TTS is form-encoded and returns
 * audio bytes (or a JSON error with `err_no`). Short-text TTS is limited to
 * about 120 GBK bytes, so long replies are split and the MP3 chunks are
 * concatenated.
 */

import { splitSpeechText } from "./voice-text.js";

export const BAIDU_TOKEN_URL = "https://aip.baidubce.com/oauth/2.0/token";
export const BAIDU_ASR_URL = "https://vop.baidu.com/server_api";
export const BAIDU_TTS_URL = "https://tsn.baidu.com/text2audio";
export const BAIDU_DEFAULT_ASR_MODEL = "1537";
export const BAIDU_DEFAULT_VOICE = "0";

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_TTS_CHARS = 50;

export class BaiduVoiceError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
    this.name = "BaiduVoiceError";
  }
}

export interface BaiduCredentials {
  apiKey: string;
  secretKey: string;
}

export interface BaiduAsrOptions {
  credentials: BaiduCredentials;
  /** dev_pid, e.g. "1537" for Mandarin. */
  model?: string;
  language?: string;
  endpoint?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface BaiduTtsOptions {
  credentials: BaiduCredentials;
  /** Dummy model id; Baidu TTS selects a `per` voice, not a model. */
  model?: string;
  /** Speaker id (`per`), e.g. "0" for 度小美. */
  voice: string;
  /** 0.5-2.0; mapped to Baidu's 0..15 speed scale. */
  speed?: number;
  endpoint?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

const tokenCache = new Map<string, CachedToken>();

function tokenKey(credentials: BaiduCredentials): string {
  return `${credentials.apiKey}\u0000${credentials.secretKey}`;
}

function timeoutSignal(signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function accessToken(credentials: BaiduCredentials, options: { signal?: AbortSignal; timeoutMs?: number }): Promise<string> {
  const apiKey = credentials.apiKey.trim();
  const secretKey = credentials.secretKey.trim();
  if (!apiKey || !secretKey) throw new BaiduVoiceError("缺少百度智能云的 API Key 或 Secret Key。", 400);

  const cached = tokenCache.get(tokenKey(credentials));
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  const url = `${BAIDU_TOKEN_URL}?grant_type=client_credentials&client_id=${encodeURIComponent(apiKey)}&client_secret=${encodeURIComponent(secretKey)}`;
  let response: Response;
  try {
    response = await fetch(url, { method: "POST", signal: timeoutSignal(options.signal, options.timeoutMs) });
  } catch (error) {
    if ((error as Error).name === "TimeoutError") throw new BaiduVoiceError("获取百度 access_token 超时，请稍后再试。", 504);
    if ((error as Error).name === "AbortError") throw new BaiduVoiceError("请求已取消。", 499);
    throw new BaiduVoiceError(`无法连接百度鉴权服务（${(error as Error).message}）。`, 502);
  }
  if (!response.ok) {
    throw new BaiduVoiceError(`获取百度 access_token 失败：厂商返回 ${response.status}。`, 502);
  }
  const json = await response.json() as {
    access_token?: unknown;
    expires_in?: unknown;
    error?: unknown;
    error_description?: unknown;
  };
  if (typeof json.access_token !== "string" || !json.access_token) {
    const detail = typeof json.error_description === "string"
      ? json.error_description
      : typeof json.error === "string"
        ? json.error
        : "没有返回 access_token";
    throw new BaiduVoiceError(`获取百度 access_token 失败：${detail}（请检查 API Key / Secret Key）。`, 502);
  }
  const ttl = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 2_592_000;
  tokenCache.set(tokenKey(credentials), {
    token: json.access_token,
    expiresAt: Date.now() + ttl * 1000,
  });
  return json.access_token;
}

function asrFormat(mimeType: string): string | undefined {
  const type = mimeType.split(";")[0].trim().toLowerCase();
  if (type.includes("wav")) return "wav";
  if (type.includes("pcm")) return "pcm";
  if (type.includes("amr")) return "amr";
  if (type.includes("mp4") || type.includes("m4a")) return "m4a";
  return undefined;
}

function asrError(errNo: number, errMsg: string): BaiduVoiceError {
  const hint = errNo === 3302
    ? "（access_token 无效或已过期）"
    : errNo === 3305
      ? "（请求过于频繁或额度不足）"
      : errNo === 3308 || errNo === 3310 || errNo === 3316
        ? "（音频太长，请分段说）"
        : errNo === 3301
          ? "（音频质量太差）"
          : "";
  return new BaiduVoiceError(`百度语音识别失败：${errMsg || `错误码 ${errNo}`}${hint}`, 502);
}

/** Transcribe one utterance through Baidu short-speech recognition. */
export async function transcribeBaidu(
  audio: Buffer,
  mimeType: string,
  options: BaiduAsrOptions,
): Promise<string> {
  const format = asrFormat(mimeType);
  if (!format) {
    throw new BaiduVoiceError("百度语音识别只支持 WAV / PCM / AMR / M4A 录音，请改用 WAV。", 415);
  }
  const token = await accessToken(options.credentials, options);
  const url = options.endpoint?.trim() || BAIDU_ASR_URL;
  const body = {
    format,
    rate: 16_000,
    channel: 1,
    cuid: "yours",
    token,
    dev_pid: Number(options.model?.trim() || BAIDU_DEFAULT_ASR_MODEL) || 1537,
    speech: audio.toString("base64"),
    len: audio.length,
  };

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: timeoutSignal(options.signal, options.timeoutMs),
    });
  } catch (error) {
    if ((error as Error).name === "TimeoutError") throw new BaiduVoiceError("百度语音识别超时，请稍后再试。", 504);
    if ((error as Error).name === "AbortError") throw new BaiduVoiceError("语音识别已取消。", 499);
    throw new BaiduVoiceError(`无法连接百度语音识别（${(error as Error).message}）。`, 502);
  }
  if (!response.ok) {
    throw new BaiduVoiceError(`百度语音识别失败：厂商返回 ${response.status}。`, 502);
  }
  const json = await response.json() as {
    err_no?: unknown;
    err_msg?: unknown;
    result?: unknown;
  };
  const errNo = typeof json.err_no === "number" ? json.err_no : -1;
  if (errNo !== 0) throw asrError(errNo, typeof json.err_msg === "string" ? json.err_msg : "");
  return Array.isArray(json.result)
    ? json.result.filter((item): item is string => typeof item === "string").join("").trim()
    : "";
}

function speedValue(speed?: number): number {
  const value = Math.round(5 * (speed ?? 1));
  return Math.max(0, Math.min(15, value));
}

async function synthesizeChunk(
  chunk: string,
  options: BaiduTtsOptions,
  token: string,
): Promise<Buffer> {
  const params = new URLSearchParams({
    tex: chunk,
    tok: token,
    cuid: "yours",
    ctp: "1",
    lan: "zh",
    per: options.voice.trim() || BAIDU_DEFAULT_VOICE,
    aue: "3",
    spd: String(speedValue(options.speed)),
    pit: "5",
    vol: "5",
  });
  const url = options.endpoint?.trim() || BAIDU_TTS_URL;

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
      signal: timeoutSignal(options.signal, options.timeoutMs),
    });
  } catch (error) {
    if ((error as Error).name === "TimeoutError") throw new BaiduVoiceError("百度语音合成超时，请稍后再试。", 504);
    if ((error as Error).name === "AbortError") throw new BaiduVoiceError("语音合成已取消。", 499);
    throw new BaiduVoiceError(`无法连接百度语音合成（${(error as Error).message}）。`, 502);
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!response.ok || contentType.includes("json")) {
    let detail = "";
    try {
      const json = await response.json() as { err_no?: unknown; err_msg?: unknown };
      const code = typeof json.err_no === "number" ? json.err_no : response.status;
      detail = `${code} ${typeof json.err_msg === "string" ? json.err_msg : ""}`.trim();
    } catch {
      detail = `厂商返回 ${response.status}`;
    }
    throw new BaiduVoiceError(`百度语音合成失败：${detail || "未知错误"}`, 502);
  }

  const audio = Buffer.from(await response.arrayBuffer());
  if (!audio.length) throw new BaiduVoiceError("语音合成失败：百度没有返回音频。", 502);
  return audio;
}

/** Synthesize one reply through Baidu online TTS. */
export async function synthesizeBaidu(
  text: string,
  options: BaiduTtsOptions,
): Promise<{ audio: Buffer; mimeType: string }> {
  const chunks = splitSpeechText(text, MAX_TTS_CHARS);
  if (!chunks.length) throw new BaiduVoiceError("没有可以朗读的文字。", 400);
  const token = await accessToken(options.credentials, options);
  const buffers: Buffer[] = [];
  for (const chunk of chunks) buffers.push(await synthesizeChunk(chunk, options, token));
  return { audio: Buffer.concat(buffers), mimeType: "audio/mpeg" };
}
