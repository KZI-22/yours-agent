/**
 * Volcengine Seed TTS 3.0 adapter.
 *
 * The endpoint streams JSONL events over HTTP: `audio` events carry base64
 * chunks and `error` events carry a failure. Yours synthesizes whole replies,
 * so this module buffers the response and returns one audio buffer instead of
 * exposing a streaming API to the rest of the app.
 */

import { randomUUID } from "node:crypto";

export const VOLC_TTS_BASE = "https://voice.cn-beijing.volces.com";
export const VOLC_TTS_DEFAULT_MODEL = "doubao-seed-tts-3.0";

const REQUEST_TIMEOUT_MS = 60_000;

/** A local TTS failure with the HTTP status the API route should use. */
export class VolcTtsError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
    this.name = "VolcTtsError";
  }
}

export interface VolcTtsOptions {
  apiKey: string;
  model?: string;
  voice: string;
  /** 0.5-2.0; absent means the vendor default. */
  speed?: number;
  /** Override the default host, mostly for tests. */
  endpoint?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function timeoutSignal(signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function failure(response: Response, detail: string): VolcTtsError {
  const reason = response.status === 401 || response.status === 403
    ? "Key 无效或没有权限"
    : response.status === 404
      ? "接口或音色不存在"
      : response.status === 429
        ? "请求过于频繁或额度不足"
        : `厂商返回 ${response.status}`;
  return new VolcTtsError(`语音合成失败：${reason}${detail ? `（${detail.trim().slice(0, 160)}）` : ""}`, 502);
}

/** Synthesize one reply through Volcengine Seed TTS 3.0. */
export async function synthesizeVolcTts(
  text: string,
  options: VolcTtsOptions,
): Promise<{ audio: Buffer; mimeType: string }> {
  const apiKey = options.apiKey.trim();
  if (!apiKey) throw new VolcTtsError("缺少火山语音合成的 API Key。", 400);
  const voice = options.voice.trim();
  if (!voice) throw new VolcTtsError("缺少火山语音合成的音色。", 400);

  const base = (options.endpoint?.trim() || VOLC_TTS_BASE).replace(/\/+$/, "");
  const url = `${base}/api/v3/text-to-speech/${encodeURIComponent(voice)}/streaming`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "X-Api-Key": apiKey,
        "Content-Type": "application/json",
        "X-Request-Id": randomUUID(),
      },
      body: JSON.stringify({
        text,
        model_id: options.model?.trim() || VOLC_TTS_DEFAULT_MODEL,
        output_format: { format: "mp3", sample_rate: 24_000 },
        ...(options.speed ? { voice_settings: { speed: options.speed } } : {}),
      }),
      signal: timeoutSignal(options.signal, options.timeoutMs),
    });
  } catch (error) {
    if ((error as Error).name === "TimeoutError") throw new VolcTtsError("火山语音合成超时，请稍后再试。", 504);
    if ((error as Error).name === "AbortError") throw new VolcTtsError("语音合成已取消。", 499);
    throw new VolcTtsError(`语音合成失败：无法连接火山语音合成服务（${(error as Error).message}）。`, 502);
  }

  if (!response.ok) throw failure(response, await response.text().catch(() => ""));

  // The body is JSONL: one event object per line, and a chunk may split a line
  // across TCP packets, so read the whole body before parsing.
  const body = await response.text();
  const chunks: Buffer[] = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.event === "error") {
      const error = event.error as Record<string, unknown> | undefined;
      const message = typeof error?.message === "string" ? error.message : String(event.message ?? "未知错误");
      throw new VolcTtsError(`火山语音合成失败：${message}`, 502);
    }
    if (event.event === "audio" && typeof event.audio === "string" && event.audio) {
      chunks.push(Buffer.from(event.audio, "base64"));
    }
  }
  if (!chunks.length) throw new VolcTtsError("语音合成失败：火山没有返回音频。", 502);

  return { audio: Buffer.concat(chunks), mimeType: "audio/mpeg" };
}
