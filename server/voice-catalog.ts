import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { VoiceKind, VoiceOption, VoicePreset } from "./voice.js";

export interface VoiceCatalog {
  models: string[];
  voices: VoiceOption[];
  warning?: string;
}

export function catalogType(preset: VoicePreset, kind: VoiceKind) {
  if (!preset.kinds.includes(kind)) return undefined;
  if (preset.id === "system" || preset.id === "minimax") return "voices";
  if (preset.id === "siliconflow" && kind === "tts") return "both";
  return preset.protocols?.[kind] ? undefined : "models";
}

function field(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() && value.length <= 512 ? value.trim() : undefined;
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(item => item && typeof item === "object") : [];
}

// A compatible /models response often mixes chat, image and speech endpoints.
// Never treat a generic audio/realtime chat model as a speech model.
const patterns = {
  stt: /automatic-speech-recognition|whisper|sensevoice|telespeech|paraformer|transcrib|transcription|speech[-_ ]to[-_ ]text|(?:^|[-_/ .])(asr|stt)(?:$|[-_/ .])/i,
  tts: /indextts|cosyvoice|kokoro|fish[-_]speech|text[-_ ]to[-_ ]speech|(?:^|[-_/ .])tts(?:$|[-_/ .])/i,
};

function speechModels(data: unknown, kind: VoiceKind, preset: VoicePreset): string[] {
  const ids = new Set<string>();
  for (const item of Array.isArray(data) ? data : []) {
    const id = field(item) ?? field(item?.id) ?? field(item?.model);
    if (!id || /realtime|diarize|embedding/i.test(id)) continue;
    const task = field(item?.sub_type) ?? field(item?.task) ?? field(item?.pipeline_tag) ?? "";
    if (patterns.stt.test(task) || patterns.tts.test(task)) {
      if (patterns[kind].test(task)) ids.add(id);
    } else if (preset[kind]?.models.includes(id) || patterns[kind].test(id)) {
      ids.add(id);
    }
  }
  return [...ids];
}

export function parseSystemVoices(output: string): VoiceOption[] {
  const languages = new Intl.DisplayNames(["zh-CN"], { type: "language" });
  const voices: VoiceOption[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^(.+?)\s+([a-z]{2,3}_[A-Z]{2})\s+#/.exec(line);
    if (!match) continue;
    const id = match[1].trim();
    const language = languages.of(match[2].replace("_", "-"));
    voices.push({ id, label: id.includes("(") ? id : `${id} · ${language}` });
  }
  return voices;
}

async function request(url: string, key: string | undefined, signal: AbortSignal, body?: object) {
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: {
      Accept: "application/json",
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(String(response.status));
  }
  const raw = await response.text();
  if (raw.length > 4 * 1024 * 1024) throw new Error("oversize");
  const data = JSON.parse(raw);
  if (!data || typeof data !== "object") throw new Error("invalid");
  return data as Record<string, unknown>;
}

function minimaxVoices(data: Record<string, unknown>): VoiceOption[] {
  const result: VoiceOption[] = [];
  for (const [group, label] of [["system_voice", "系统"], ["voice_cloning", "复刻"], ["voice_generation", "自定义"]]) {
    for (const row of records(data[group])) {
      const id = field(row.voice_id);
      if (id) result.push({ id, label: `${field(row.voice_name) ?? id} · ${label}` });
    }
  }
  return result;
}

async function siliconVoices(base: string, key: string | undefined, signal: AbortSignal): Promise<VoiceOption[]> {
  const data = await request(`${base}/audio/voice/list`, key, signal);
  if (!Array.isArray(data.results)) throw new Error("invalid");
  return records(data.results).flatMap(row => {
    const id = field(row.uri);
    const model = field(row.model);
    return id && model ? [{ id, label: `${field(row.customName) ?? id} · 自定义`, models: [model] }] : [];
  });
}

/** Only enumerate metadata. No audio upload, sample generation or settings writes. */
export async function fetchVoiceCatalog(
  preset: VoicePreset, kind: VoiceKind, base: string, key: string | undefined, abort?: AbortSignal,
): Promise<VoiceCatalog> {
  const timeout = AbortSignal.timeout(8000);
  const signal = abort ? AbortSignal.any([timeout, abort]) : timeout;
  const catalog: VoiceCatalog = { models: [], voices: [] };
  try {
    if (preset.id === "system") {
      const { stdout } = await promisify(execFile)("/usr/bin/say", ["-v", "?"], { signal, encoding: "utf8" });
      catalog.voices = parseSystemVoices(stdout);
    } else if (preset.id === "minimax") {
      const data = await request(`${base}/v1/get_voice`, key, signal, { voice_type: "all" });
      const status = (data.base_resp as { status_code?: number } | undefined)?.status_code;
      if (status) throw new Error(status === 1004 ? "401" : "vendor");
      catalog.voices = minimaxVoices(data);
    } else {
      const silicon = preset.id === "siliconflow";
      const [models, voices] = await Promise.allSettled([
        request(`${base}/models${silicon ? "?type=audio" : ""}`, key, signal),
        silicon && kind === "tts" ? siliconVoices(base, key, signal) : Promise.resolve([]),
      ]);
      if (voices.status === "fulfilled") catalog.voices = voices.value;
      else catalog.warning = "自定义音色未能获取。";
      if (models.status === "rejected") throw models.reason;
      catalog.models = speechModels(models.value.data ?? models.value.models, kind, preset);
      if (!catalog.models.length) catalog.warning = "未找到匹配的语音模型。";
    }
    if (!catalog.models.length && !catalog.voices.length) catalog.warning ??= "服务没有返回可用音色。";
  } catch (error) {
    // Never forward vendor error bodies, credentials, URLs or local process details.
    catalog.warning = timeout.aborted ? "获取列表超时。"
      : error instanceof Error && ["401", "403"].includes(error.message) ? "请检查 API Key 和访问权限。"
      : "暂时无法获取列表。";
  }
  return catalog;
}
