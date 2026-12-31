/**
 * MiniMax synchronous T2A adapter.
 *
 * MiniMax returns audio as a hex string by default (`output_format: "hex"`),
 * not base64. The request carries both the API key (Authorization) and the
 * account's GroupId (query string), so the settings dialog asks for two
 * credentials. MiniMax exposes TTS only; it is not an STT vendor here.
 */

import { randomUUID } from "node:crypto";

export const MINIMAX_BASE = "https://api.minimaxi.com";
export const MINIMAX_DEFAULT_MODEL = "speech-02-hd";

const REQUEST_TIMEOUT_MS = 60_000;

export class MinimaxVoiceError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
    this.name = "MinimaxVoiceError";
  }
}

export interface MinimaxVoiceCredentials {
  apiKey: string;
  groupId: string;
}

export interface MinimaxTtsOptions {
  credentials: MinimaxVoiceCredentials;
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

function failure(response: Response, detail: string): MinimaxVoiceError {
  const reason = response.status === 401 || response.status === 403
    ? "Key 无效或没有权限"
    : response.status === 404
      ? "接口或模型不存在"
      : response.status === 429
        ? "请求过于频繁或额度不足"
        : `厂商返回 ${response.status}`;
  return new MinimaxVoiceError(`语音合成失败：${reason}${detail ? `（${detail.trim().slice(0, 160)}）` : ""}`, 502);
}

/** Synthesize one reply through MiniMax T2A v2. */
export async function synthesizeMinimax(
  text: string,
  options: MinimaxTtsOptions,
): Promise<{ audio: Buffer; mimeType: string }> {
  const apiKey = options.credentials.apiKey.trim();
  if (!apiKey) throw new MinimaxVoiceError("缺少 MiniMax 的 API Key。", 400);
  const groupId = options.credentials.groupId.trim();
  if (!groupId) throw new MinimaxVoiceError("缺少 MiniMax 的 GroupId。", 400);
  const voice = options.voice.trim();
  if (!voice) throw new MinimaxVoiceError("缺少 MiniMax 的音色。", 400);

  const base = (options.endpoint?.trim() || MINIMAX_BASE).replace(/\/+$/, "");
  const url = `${base}/v1/t2a_v2?GroupId=${encodeURIComponent(groupId)}`;
  const body = {
    model: options.model?.trim() || MINIMAX_DEFAULT_MODEL,
    text,
    stream: false,
    output_format: "hex",
    voice_setting: {
      voice_id: voice,
      speed: options.speed ?? 1,
      vol: 1,
      pitch: 0,
    },
    audio_setting: {
      sample_rate: 32_000,
      bitrate: 128_000,
      format: "mp3",
      channel: 1,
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
    if ((error as Error).name === "TimeoutError") throw new MinimaxVoiceError("MiniMax 语音合成超时，请稍后再试。", 504);
    if ((error as Error).name === "AbortError") throw new MinimaxVoiceError("语音合成已取消。", 499);
    throw new MinimaxVoiceError(`语音合成失败：无法连接 MiniMax（${(error as Error).message}）。`, 502);
  }
  if (!response.ok) throw failure(response, await response.text().catch(() => ""));

  const json = await response.json() as {
    data?: { audio?: unknown };
    base_resp?: { status_code?: unknown; status_msg?: unknown };
    extra_info?: unknown;
  };
  const status = json.base_resp?.status_code;
  if (typeof status === "number" && status !== 0) {
    const message = typeof json.base_resp?.status_msg === "string" ? json.base_resp.status_msg : `状态码 ${status}`;
    const hint = status === 1004 || status === 1002 ? "（Key 或 GroupId 无效）" : "";
    throw new MinimaxVoiceError(`MiniMax 语音合成失败：${message}${hint}`, 502);
  }
  const hex = json.data?.audio;
  if (typeof hex !== "string" || !hex) throw new MinimaxVoiceError("语音合成失败：MiniMax 没有返回音频。", 502);
  const audio = Buffer.from(hex, "hex");
  if (!audio.length) throw new MinimaxVoiceError("语音合成失败：MiniMax 返回的音频为空。", 502);
  return { audio, mimeType: "audio/mpeg" };
}
