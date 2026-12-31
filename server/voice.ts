/**
 * Voice: speech-to-text for voice input and text-to-speech for spoken replies.
 *
 * The default path is the OpenAI-compatible audio API
 * (`/audio/transcriptions` and `/audio/speech`), which OpenAI, SiliconFlow,
 * Groq and local servers such as Speaches implement. Vendors that do not speak
 * that protocol (Volcengine, Alibaba Cloud Model Studio, macOS `say`) live
 * behind protocol adapters. A capability exists only when the user configured
 * it: there is no browser speech fallback. Settings live in `.data/voice.json`
 * without secrets; credentials are stored per vendor and per field in the
 * shared credential store, so one vendor key serves both directions.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { VOICE_FILE } from "./env.js";
import { createLogger, formatDuration } from "./log.js";
import { maskKey, normalizeBaseUrl, readKeySync, saveKey } from "./settings.js";
import { catalogType, fetchVoiceCatalog } from "./voice-catalog.js";
import { synthesizeSystemSpeech } from "./system-tts.js";
import { transcribeVolc, VOLC_ASR_ENDPOINT, VOLC_DEFAULT_RESOURCE_ID } from "./volc-asr.js";
import { synthesizeVolcTts, VOLC_TTS_BASE, VOLC_TTS_DEFAULT_MODEL } from "./volc-tts.js";
import {
  ALIYUN_ASR_MODEL,
  ALIYUN_DEFAULT_BASE,
  ALIYUN_TTS_MODEL,
  synthesizeAliyunTts,
  transcribeAliyun,
} from "./aliyun-voice.js";
import {
  BAIDU_DEFAULT_ASR_MODEL,
  BAIDU_DEFAULT_VOICE,
  synthesizeBaidu,
  transcribeBaidu,
} from "./baidu-voice.js";
import {
  IFLYTEK_DEFAULT_VOICE,
  IFLYTEK_IAT_PATH,
  synthesizeIflytek,
  transcribeIflytek,
} from "./iflytek-voice.js";
import { synthesizeMinimax, MINIMAX_DEFAULT_MODEL } from "./minimax-voice.js";
import {
  TENCENT_ASR_HOST,
  TENCENT_DEFAULT_ASR_MODEL,
  TENCENT_DEFAULT_VOICE,
  synthesizeTencent,
  transcribeTencent,
} from "./tencent-voice.js";

const log = createLogger("voice");

export type VoiceKind = "stt" | "tts";

export interface VoiceOption {
  id: string;
  label: string;
  models?: string[];
}

/** One credential field a vendor needs; most vendors need only `apiKey`. */
export interface VoiceAuthField {
  key: string;
  label: string;
  placeholder?: string;
  secret?: boolean;
  helpUrl?: string;
  /** Optional fields may stay empty (e.g. an optional workspace id). */
  optional?: boolean;
}

export type VoiceProtocol =
  | "openai"
  | "volc-asr"
  | "volc-tts"
  | "aliyun-asr"
  | "aliyun-tts"
  | "tencent-asr"
  | "tencent-tts"
  | "baidu-asr"
  | "baidu-tts"
  | "iflytek-asr"
  | "iflytek-tts"
  | "minimax-tts"
  | "system";

export interface VoicePreset {
  id: string;
  name: string;
  kinds: VoiceKind[];
  baseUrl?: string;
  /** Per-direction endpoint overrides; falls back to `baseUrl`. */
  baseUrls?: Partial<Record<VoiceKind, string>>;
  keyUrl?: string;
  /** Environment variable used when no voice key is stored. */
  keyEnv?: string;
  /** pi provider whose stored API key can be reused. */
  keyProvider?: string;
  /** Local servers usually need no key. */
  keylessDefault?: boolean;
  /** The provider has no credential at all (macOS system speech). */
  keyless?: boolean;
  custom?: boolean;
  /** Wire protocol per direction; absent means the OpenAI-compatible audio API. */
  protocols?: Partial<Record<VoiceKind, VoiceProtocol>>;
  /** Credential fields; absent means one `apiKey` field. */
  auth?: VoiceAuthField[];
  hint?: string;
  stt?: { models: string[]; languages?: boolean; resourceId?: boolean };
  tts?: { models: string[]; voices: VoiceOption[]; speed?: boolean };
}

const DEFAULT_AUTH: VoiceAuthField[] = [{ key: "apiKey", label: "API Key", secret: true }];

/** Credential fields for a preset; keyless providers need none. */
export function authFields(preset: VoicePreset): VoiceAuthField[] {
  if (preset.keyless) return [];
  return preset.auth?.length ? preset.auth : DEFAULT_AUTH;
}

function protocolFor(preset: VoicePreset, kind: VoiceKind): VoiceProtocol {
  return preset.protocols?.[kind] ?? "openai";
}

const OPENAI_VOICES: VoiceOption[] = [
  { id: "alloy", label: "Alloy · 中性" },
  { id: "ash", label: "Ash · 男声" },
  { id: "ballad", label: "Ballad · 男声", models: ["gpt-4o-mini-tts"] },
  { id: "verse", label: "Verse", models: ["gpt-4o-mini-tts"] },
  { id: "marin", label: "Marin", models: ["gpt-4o-mini-tts"] },
  { id: "cedar", label: "Cedar", models: ["gpt-4o-mini-tts"] },
  { id: "coral", label: "Coral · 女声", models: ["gpt-4o-mini-tts"] },
  { id: "echo", label: "Echo · 男声" },
  { id: "fable", label: "Fable · 英式" },
  { id: "nova", label: "Nova · 女声" },
  { id: "onyx", label: "Onyx · 低沉男声" },
  { id: "sage", label: "Sage · 女声", models: ["gpt-4o-mini-tts"] },
  { id: "shimmer", label: "Shimmer · 女声" },
];

const KOKORO = "speaches-ai/Kokoro-82M-v1.0-ONNX";
const COSYVOICE = "FunAudioLLM/CosyVoice2-0.5B";
const SILICON_VOICES: VoiceOption[] = [
  ["alex", "沉稳男声"], ["benjamin", "低沉男声"], ["charles", "磁性男声"], ["david", "欢快男声"],
  ["anna", "沉稳女声"], ["bella", "激情女声"], ["claire", "温柔女声"], ["diana", "欢快女声"],
].flatMap(([id, label]) => [COSYVOICE, "fishaudio/fish-speech-1.4"].map(model => ({
  id: `${model}:${id}`, label: `${id} · ${label}`, models: [model],
})));

/** Seed TTS 3.0 voices. The full catalog is large; the field also accepts manual ids. */
const VOLC_TTS_VOICES: VoiceOption[] = [
  { id: "multi_female_tuanzi_v3_uranus_bigtts", label: "团子 · 女声" },
  { id: "multi_male_taocheng_v3_uranus_bigtts", label: "小天 · 男声" },
  { id: "multi_male_m191_v3_uranus_bigtts", label: "云舟 · 男声" },
  { id: "multi_female_xiaoxue_v3_uranus_bigtts", label: "儿童绘本 · 女声" },
];

/** A few CosyVoice system voices; the field also accepts cloned voice ids. */
const ALIYUN_VOICES: VoiceOption[] = [
  { id: "longanyang", label: "龙安洋 · 男声", models: [ALIYUN_TTS_MODEL] },
  { id: "longanhuan_v3", label: "龙安欢 · 女声", models: [ALIYUN_TTS_MODEL] },
  { id: "longanhuan_v3.1", label: "龙安欢 · 女声", models: ["qwen-audio-3.1-tts-flash"] },
  { id: "longanlang_v3.1", label: "龙安朗 · 男声", models: ["qwen-audio-3.1-tts-flash"] },
  { id: "longxiaochun_v2", label: "龙小淳 · 女声", models: ["cosyvoice-v2"] },
  { id: "longxiaoxia_v2", label: "龙小夏 · 女声", models: ["cosyvoice-v2"] },
];

/** Tencent VoiceType ids; the field also accepts other subscribed voices. */
const TENCENT_VOICES: VoiceOption[] = [
  { id: TENCENT_DEFAULT_VOICE, label: "智瑜 · 女声" },
  { id: "1002", label: "智聆 · 女声" },
  { id: "1003", label: "智美 · 女声" },
  { id: "1004", label: "智云 · 男声" },
  { id: "1005", label: "智莉 · 女声" },
  { id: "1006", label: "智言 · 男声" },
];

/** Baidu `per` speaker ids. */
const BAIDU_VOICES: VoiceOption[] = [
  { id: BAIDU_DEFAULT_VOICE, label: "度小美 · 女声" },
  { id: "1", label: "度小宇 · 男声" },
  { id: "3", label: "度逍遥 · 男声" },
  { id: "4", label: "度丫丫 · 女声" },
  { id: "5003", label: "度逍遥（精品）· 男声" },
  { id: "5118", label: "度小鹿 · 女声" },
  { id: "106", label: "度博文 · 男声" },
  { id: "110", label: "度小童 · 女声" },
];

/** iFlytek `vcn` voices; more voices can be enabled in the console. */
const IFLYTEK_VOICES: VoiceOption[] = [
  { id: IFLYTEK_DEFAULT_VOICE, label: "小燕 · 女声" },
  { id: "aisjiuxu", label: "许久 · 男声" },
  { id: "aisxping", label: "小萍 · 女声" },
  { id: "aisjinger", label: "小婧 · 女声" },
  { id: "aisbabyxu", label: "许小宝 · 童声" },
];

/** MiniMax `voice_id` voices. */
const MINIMAX_VOICES: VoiceOption[] = [
  { id: "female-shaonv", label: "少女 · 女声" },
  { id: "female-yujie", label: "御姐 · 女声" },
  { id: "female-chengshu", label: "成熟女性" },
  { id: "female-tianmei", label: "甜美女性" },
  { id: "male-qn-qingse", label: "青涩青年 · 男声" },
  { id: "male-qn-jingying", label: "精英青年 · 男声" },
  { id: "presenter_male", label: "主持人 · 男声" },
  { id: "presenter_female", label: "主持人 · 女声" },
];

export const VOICE_PRESETS: VoicePreset[] = [
  {
    id: "siliconflow",
    name: "硅基流动 SiliconFlow",
    kinds: ["stt", "tts"],
    baseUrl: "https://api.siliconflow.cn/v1",
    keyUrl: "https://cloud.siliconflow.cn/account/ak",
    keyEnv: "SILICONFLOW_API_KEY",
    hint: "国内直连，中文识别和合成效果好，一个 Key 同时用于识别和朗读。",
    stt: { models: ["FunAudioLLM/SenseVoiceSmall", "TeleAI/TeleSpeechASR"] },
    tts: { models: [COSYVOICE], voices: SILICON_VOICES, speed: true },
  },
  {
    id: "openai",
    name: "OpenAI",
    kinds: ["stt", "tts"],
    baseUrl: "https://api.openai.com/v1",
    keyUrl: "https://platform.openai.com/api-keys",
    keyEnv: "OPENAI_API_KEY",
    keyProvider: "openai",
    stt: { models: ["gpt-4o-mini-transcribe", "gpt-4o-transcribe", "whisper-1"], languages: true },
    tts: { models: ["gpt-4o-mini-tts", "tts-1", "tts-1-hd"], voices: OPENAI_VOICES, speed: true },
  },
  {
    id: "groq",
    name: "Groq",
    kinds: ["stt"],
    baseUrl: "https://api.groq.com/openai/v1",
    keyUrl: "https://console.groq.com/keys",
    keyEnv: "GROQ_API_KEY",
    keyProvider: "groq",
    hint: "Whisper 识别速度很快；Groq 不提供可用的中文语音合成。",
    stt: { models: ["whisper-large-v3-turbo", "whisper-large-v3"], languages: true },
  },
  {
    id: "volc",
    name: "火山引擎（豆包）",
    kinds: ["stt", "tts"],
    baseUrl: VOLC_ASR_ENDPOINT,
    baseUrls: { stt: VOLC_ASR_ENDPOINT, tts: VOLC_TTS_BASE },
    keyUrl: "https://console.volcengine.com/speech/",
    keyEnv: "VOLC_ASR_API_KEY",
    protocols: { stt: "volc-asr", tts: "volc-tts" },
    hint: "豆包语音：识别用 Seed-ASR，合成用 Seed TTS 3.0。Key 来自火山引擎语音技术控制台，不是方舟 ARK Key；识别会把录音转成 16 kHz 单声道 WAV。",
    stt: { models: ["bigmodel"], languages: true, resourceId: true },
    tts: { models: [VOLC_TTS_DEFAULT_MODEL], voices: VOLC_TTS_VOICES, speed: true },
  },
  {
    id: "aliyun",
    name: "阿里云百炼",
    kinds: ["stt", "tts"],
    baseUrl: ALIYUN_DEFAULT_BASE,
    keyUrl: "https://bailian.console.aliyun.com/?apiKey=1",
    keyEnv: "DASHSCOPE_API_KEY",
    protocols: { stt: "aliyun-asr", tts: "aliyun-tts" },
    auth: [
      { key: "apiKey", label: "DashScope API Key", secret: true, helpUrl: "https://bailian.console.aliyun.com/?apiKey=1" },
      { key: "workspaceId", label: "业务空间 ID（可选）", optional: true, placeholder: "留空使用默认 DashScope 域名" },
    ],
    hint: "识别用 Qwen-ASR，合成用 CosyVoice。业务空间 ID 留空时使用 dashscope.aliyuncs.com；不同地域的 Key 不通用。",
    stt: { models: [ALIYUN_ASR_MODEL], languages: true },
    tts: { models: [ALIYUN_TTS_MODEL, "cosyvoice-v2", "qwen-audio-3.1-tts-flash"], voices: ALIYUN_VOICES, speed: true },
  },
  {
    id: "tencent",
    name: "腾讯云",
    kinds: ["stt", "tts"],
    baseUrl: `https://${TENCENT_ASR_HOST}`,
    keyUrl: "https://console.cloud.tencent.com/cam/capi",
    protocols: { stt: "tencent-asr", tts: "tencent-tts" },
    auth: [
      { key: "secretId", label: "SecretId", helpUrl: "https://console.cloud.tencent.com/cam/capi" },
      { key: "secretKey", label: "SecretKey", secret: true },
    ],
    hint: "使用 CAM 密钥（SecretId + SecretKey）。识别默认 16k_zh，合成默认音色 1001；密钥需要语音识别/合成权限。",
    stt: { models: [TENCENT_DEFAULT_ASR_MODEL, "16k_zh_dialect", "16k_en"], languages: true },
    tts: { models: ["text-to-voice"], voices: TENCENT_VOICES, speed: true },
  },
  {
    id: "baidu",
    name: "百度智能云",
    kinds: ["stt", "tts"],
    baseUrl: "https://vop.baidu.com",
    keyUrl: "https://console.bce.baidu.com/ai/#/ai/speech/app/list",
    protocols: { stt: "baidu-asr", tts: "baidu-tts" },
    auth: [
      { key: "apiKey", label: "API Key", secret: true, helpUrl: "https://console.bce.baidu.com/ai/#/ai/speech/app/list" },
      { key: "secretKey", label: "Secret Key", secret: true },
    ],
    hint: "使用语音应用的 API Key + Secret Key 换取 access_token。识别默认 1537 普通话，合成默认度小美。",
    stt: { models: [BAIDU_DEFAULT_ASR_MODEL, "1737", "1637", "1837"], languages: true },
    tts: { models: ["baidu-tts"], voices: BAIDU_VOICES, speed: true },
  },
  {
    id: "iflytek",
    name: "科大讯飞",
    kinds: ["stt", "tts"],
    baseUrl: `wss://iat-api.xfyun.cn${IFLYTEK_IAT_PATH}`,
    keyUrl: "https://console.xfyun.cn/services/iat",
    protocols: { stt: "iflytek-asr", tts: "iflytek-tts" },
    auth: [
      { key: "appId", label: "APPID", helpUrl: "https://console.xfyun.cn/services/iat" },
      { key: "apiKey", label: "APIKey", secret: true },
      { key: "apiSecret", label: "APISecret", secret: true },
    ],
    hint: "使用讯飞开放平台的 APPID、APIKey、APISecret。识别最长 60 秒，合成默认小燕。",
    stt: { models: ["iat"], languages: true },
    tts: { models: ["tts"], voices: IFLYTEK_VOICES, speed: true },
  },
  {
    id: "minimax",
    name: "MiniMax",
    kinds: ["tts"],
    baseUrl: "https://api.minimaxi.com",
    keyUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key",
    protocols: { tts: "minimax-tts" },
    auth: [
      { key: "apiKey", label: "API Key", secret: true, helpUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key" },
      { key: "groupId", label: "GroupId", helpUrl: "https://platform.minimaxi.com/user-center/basic-information" },
    ],
    hint: "使用 API Key + GroupId；合成默认 speech-02-hd，返回 hex 音频。",
    tts: { models: [MINIMAX_DEFAULT_MODEL, "speech-02-turbo", "speech-2.5-hd-preview"], voices: MINIMAX_VOICES, speed: true },
  },
  {
    id: "local",
    name: "本地服务",
    kinds: ["stt", "tts"],
    baseUrl: "http://127.0.0.1:8000/v1",
    keylessDefault: true,
    custom: true,
    hint: "Speaches、LocalAI 等 OpenAI 兼容的本地语音服务；音频不出本机。",
    stt: { models: ["Systran/faster-whisper-small", "Systran/faster-distil-whisper-large-v3"], languages: true },
    tts: {
      models: [KOKORO],
      voices: [
        { id: "zf_xiaobei", label: "zf_xiaobei · 中文女声", models: [KOKORO] },
        { id: "af_heart", label: "af_heart · 英文女声", models: [KOKORO] },
      ],
      speed: true,
    },
  },
  {
    id: "custom",
    name: "自定义（OpenAI 兼容）",
    kinds: ["stt", "tts"],
    custom: true,
    hint: "任意实现了 /audio/transcriptions 或 /audio/speech 的网关。",
    stt: { models: [], languages: true },
    tts: { models: [], voices: [], speed: true },
  },
];

if (process.platform === "darwin") {
  VOICE_PRESETS.unshift({
    id: "system",
    name: "macOS 系统语音",
    kinds: ["tts"],
    keyless: true,
    keylessDefault: true,
    protocols: { tts: "system" },
    hint: "无需 Key，读取运行 Yours 的 Mac 上的系统音色。安装新音色后可刷新列表。",
    tts: {
      models: ["say"],
      voices: [
        { id: "Tingting", label: "Tingting · 中文女声" },
        { id: "Meijia", label: "Meijia · 台湾女声" },
        { id: "Sinji", label: "Sinji · 粤语女声" },
        { id: "Samantha", label: "Samantha · 英文女声" },
        { id: "Alex", label: "Alex · 英文男声" },
      ],
      speed: true,
    },
  });
}

export interface SttSettings {
  preset: string;
  baseUrl?: string;
  model: string;
  /** ISO-639-1 hint such as "zh"; absent means auto-detect. */
  language?: string;
  /** Volcengine resource id; absent uses the preset default. */
  resourceId?: string;
  allowNoKey?: boolean;
}

export interface TtsSettings {
  preset: string;
  baseUrl?: string;
  model: string;
  voice: string;
  /** 0.5-2.0; absent means the vendor default. */
  speed?: number;
  allowNoKey?: boolean;
}

export interface VoiceSettings {
  version: 1;
  stt?: SttSettings;
  tts?: TtsSettings;
  updatedAt: number;
}

export class VoiceError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "VoiceError";
  }
}

export function voicePreset(id: string): VoicePreset | undefined {
  return VOICE_PRESETS.find((preset) => preset.id === id);
}

export function voiceCredentialId(presetId: string): string {
  return `yours-voice-${presetId}`;
}

/* ------------------------------ persistence ------------------------------ */

let cached: { mtimeMs: number; settings: VoiceSettings | null } | null = null;

export function readVoiceSettings(file = VOICE_FILE): VoiceSettings | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    cached = null;
    return null;
  }
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.settings;
  let settings: VoiceSettings | null = null;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as VoiceSettings;
    if (data && typeof data === "object" && data.version === 1) settings = data;
  } catch (error) {
    log.warn(`voice.json 无法解析：${(error as Error).message}`);
  }
  cached = { mtimeMs: stat.mtimeMs, settings };
  return settings;
}

async function writeVoiceSettings(settings: VoiceSettings, file = VOICE_FILE): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fsp.writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await fsp.rename(temporary, file);
  } finally {
    await fsp.rm(temporary, { force: true });
  }
  cached = null;
}

/* ------------------------------ validation ------------------------------- */

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function presetFor(kind: VoiceKind, raw: unknown): VoicePreset {
  const preset = voicePreset(text(raw) ?? "");
  if (!preset) throw new VoiceError("请选择语音服务厂商。");
  if (!preset.kinds.includes(kind)) {
    throw new VoiceError(`${preset.name} 不提供${kind === "stt" ? "语音识别" : "语音合成"}。`);
  }
  return preset;
}

function endpointFor(preset: VoicePreset, raw: unknown, kind: VoiceKind): string | undefined {
  const protocol = protocolFor(preset, kind);
  if (protocol === "volc-asr" || protocol === "iflytek-asr" || protocol === "iflytek-tts") {
    const value = text(raw);
    if (!value) return undefined;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new VoiceError("该厂商的端点必须是完整的 ws(s) 地址。");
    }
    if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password) {
      throw new VoiceError("该厂商的端点必须使用 ws(s)。");
    }
    return value.replace(/\/+$/, "");
  }
  const baseUrl = normalizeBaseUrl(raw);
  if (preset.custom && !baseUrl && !preset.baseUrl) throw new VoiceError("请填写 Base URL。");
  return baseUrl && baseUrl !== preset.baseUrl ? baseUrl : undefined;
}

export function validateStt(input: Record<string, unknown>): SttSettings {
  const preset = presetFor("stt", input.preset);
  const model = text(input.model);
  if (!model) throw new VoiceError("请选择或填写语音识别模型。");
  const language = text(input.language);
  if (language && !/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(language)) {
    throw new VoiceError("识别语言请填写 ISO 语言代码，例如 zh 或 en。");
  }
  const baseUrl = endpointFor(preset, input.baseUrl, "stt");
  const resourceId = protocolFor(preset, "stt") === "volc-asr"
    ? text(input.resourceId) ?? VOLC_DEFAULT_RESOURCE_ID
    : undefined;
  if (resourceId && !/^[A-Za-z0-9._-]{1,128}$/.test(resourceId)) {
    throw new VoiceError("火山语音识别的资源 ID 格式不正确。");
  }
  return {
    preset: preset.id,
    model,
    ...(baseUrl ? { baseUrl } : {}),
    ...(language ? { language } : {}),
    ...(resourceId ? { resourceId } : {}),
    ...(preset.custom && input.allowNoKey === true ? { allowNoKey: true } : {}),
  };
}

export function validateTts(input: Record<string, unknown>): TtsSettings {
  const preset = presetFor("tts", input.preset);
  const model = text(input.model);
  if (!model) throw new VoiceError("请选择或填写语音合成模型。");
  const voice = text(input.voice);
  if (!voice) throw new VoiceError("请选择或填写音色。");
  let speed: number | undefined;
  if (input.speed !== undefined && input.speed !== null && input.speed !== "") {
    speed = Number(input.speed);
    if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) throw new VoiceError("语速需要在 0.5 到 2 之间。");
    if (speed === 1) speed = undefined;
  }
  const baseUrl = endpointFor(preset, input.baseUrl, "tts");
  return {
    preset: preset.id,
    model,
    voice,
    ...(baseUrl ? { baseUrl } : {}),
    ...(speed !== undefined ? { speed: Math.round(speed * 100) / 100 } : {}),
    ...(preset.custom && input.allowNoKey === true ? { allowNoKey: true } : {}),
  };
}

/* ------------------------------- credentials ------------------------------ */

type KeySource = "stored" | "provider" | "env";

export interface VoiceFieldStatus extends VoiceAuthField {
  configured: boolean;
  hint: string | null;
}

export interface VoiceKeyStatus {
  configured: boolean;
  source: KeySource | null;
  hint: string | null;
  /** Human-readable origin when the key is reused from elsewhere. */
  label: string | null;
  /** Per-field status so the UI renders exactly the fields a vendor needs. */
  fields: VoiceFieldStatus[];
}

interface ResolvedCredentials {
  values: Record<string, string>;
  source: KeySource | null;
  label: string | null;
}

function voiceFieldCredentialId(presetId: string, field: string): string {
  return field === "apiKey" ? voiceCredentialId(presetId) : `${voiceCredentialId(presetId)}-${field}`;
}

function resolveCredentialsSync(preset: VoicePreset, env = process.env): ResolvedCredentials {
  const values: Record<string, string> = {};
  let source: KeySource | null = null;
  for (const field of authFields(preset)) {
    const stored = readKeySync(voiceFieldCredentialId(preset.id, field.key));
    if (stored) {
      values[field.key] = stored;
      source = "stored";
    }
  }
  if (!values.apiKey && preset.keyProvider) {
    const shared = readKeySync(preset.keyProvider);
    if (shared) {
      values.apiKey = shared;
      source = "provider";
    }
  }
  if (!values.apiKey && preset.keyEnv) {
    const fromEnv = env[preset.keyEnv]?.trim();
    if (fromEnv) {
      values.apiKey = fromEnv;
      source = "env";
    }
  }
  const label = source === "provider"
    ? `复用对话模型厂商 ${preset.name} 的 Key`
    : source === "env"
      ? `读取环境变量 ${preset.keyEnv}`
      : null;
  return { values, source, label };
}

function missingFields(preset: VoicePreset, values: Record<string, string>): VoiceAuthField[] {
  return authFields(preset).filter((field) => !field.optional && !values[field.key]);
}

async function resolveCredentials(
  preset: VoicePreset,
  override?: Record<string, unknown> | string,
): Promise<Record<string, string>> {
  const values = { ...resolveCredentialsSync(preset).values };
  if (typeof override === "string") {
    if (override.trim()) values.apiKey = override.trim();
  } else if (override) {
    for (const [key, value] of Object.entries(override)) {
      if (typeof value === "string" && value.trim()) values[key] = value.trim();
    }
  }
  return values;
}

export async function saveVoiceCredentials(presetId: string, values: Record<string, unknown>): Promise<void> {
  for (const [field, value] of Object.entries(values)) {
    if (typeof value === "string" && value.trim()) {
      await saveKey(voiceFieldCredentialId(presetId, field), value);
    }
  }
}

/** Backwards-compatible single-key helper. */
export async function saveVoiceKey(presetId: string, key: string): Promise<void> {
  await saveVoiceCredentials(presetId, { apiKey: key });
}

/* ---------------------------------- view --------------------------------- */

export interface VoiceView {
  settings: VoiceSettings | null;
  capabilities: { stt: boolean; tts: boolean };
  presets: (VoicePreset & { key: VoiceKeyStatus; catalog: Record<VoiceKind, ReturnType<typeof catalogType>> })[];
}

function keyStatus(preset: VoicePreset): VoiceKeyStatus {
  const resolved = resolveCredentialsSync(preset);
  const fields = authFields(preset).map((field) => {
    const value = resolved.values[field.key];
    return { ...field, configured: Boolean(value), hint: value ? maskKey(value) : null };
  });
  return {
    configured: missingFields(preset, resolved.values).length === 0,
    source: resolved.source,
    hint: resolved.values.apiKey ? maskKey(resolved.values.apiKey) : null,
    label: resolved.label,
    fields,
  };
}

function usable(config: SttSettings | TtsSettings | undefined): boolean {
  if (!config) return false;
  const preset = voicePreset(config.preset);
  if (!preset) return false;
  if (preset.keyless || config.allowNoKey) return true;
  return missingFields(preset, resolveCredentialsSync(preset).values).length === 0;
}

export function voiceCapabilities(): { stt: boolean; tts: boolean } {
  const settings = readVoiceSettings();
  return { stt: usable(settings?.stt), tts: usable(settings?.tts) };
}

export function getVoiceView(): VoiceView {
  const settings = readVoiceSettings();
  return {
    settings,
    capabilities: { stt: usable(settings?.stt), tts: usable(settings?.tts) },
    presets: VOICE_PRESETS.map((preset) => ({
      ...preset, key: keyStatus(preset),
      catalog: { stt: catalogType(preset, "stt"), tts: catalogType(preset, "tts") },
    })),
  };
}

/** A list request can precede both the model choice and saving the key. */
export async function listVoiceCatalog(kind: VoiceKind, input: Record<string, unknown>, signal?: AbortSignal) {
  const preset = presetFor(kind, input.preset);
  if (!catalogType(preset, kind)) throw new VoiceError("该厂商使用内置列表。");
  if (preset.keyless) return fetchVoiceCatalog(preset, kind, "", undefined, signal);
  const base = endpointFor(preset, input.baseUrl, kind) ?? preset.baseUrl;
  if (!base || /[?#]/.test(base)) throw new VoiceError("请检查 Base URL。");
  let key: string | undefined;
  if (!(preset.custom && input.allowNoKey === true)) {
    key = text(input.apiKey);
    if (!key) {
      // A catalog refresh must never forward a saved key to a newly entered host.
      const saved = readVoiceSettings()?.[kind];
      const trusted = saved?.preset === preset.id ? saved.baseUrl ?? preset.baseUrl : preset.baseUrl;
      if (base !== trusted || (preset.custom && saved?.preset !== preset.id)) {
        throw new VoiceError("使用新地址获取列表时，请重新填写 API Key。");
      }
      key = resolveCredentialsSync(preset).values.apiKey;
    }
    if (!key) throw new VoiceError("请先填写 API Key。");
  }
  return fetchVoiceCatalog(preset, kind, base, key, signal);
}

export async function saveVoiceConfig(kind: VoiceKind, input: Record<string, unknown>): Promise<VoiceView> {
  const config = kind === "stt" ? validateStt(input) : validateTts(input);
  const preset = voicePreset(config.preset)!;
  const credentials: Record<string, unknown> = {};
  if (input.credentials && typeof input.credentials === "object" && !Array.isArray(input.credentials)) {
    Object.assign(credentials, input.credentials);
  }
  const legacyApiKey = text(input.apiKey);
  if (legacyApiKey) credentials.apiKey = legacyApiKey;

  if (!preset.keyless && !config.allowNoKey) {
    const resolved = await resolveCredentials(preset, credentials);
    const missing = missingFields(preset, resolved);
    if (missing.length) {
      const names = missing.map((field) => field.label).join("、");
      throw new VoiceError(preset.custom
        ? `请填写 ${names}，或勾选“无需 Key 的本地服务”。`
        : `请填写 ${names}。`);
    }
  }
  await saveVoiceCredentials(preset.id, credentials);
  const current = readVoiceSettings();
  await writeVoiceSettings({
    version: 1,
    ...(current?.stt ? { stt: current.stt } : {}),
    ...(current?.tts ? { tts: current.tts } : {}),
    [kind]: config,
    updatedAt: Date.now(),
  });
  log.info(`${kind} 已配置：${preset.id} · ${config.model}`);
  return getVoiceView();
}

export async function clearVoiceConfig(kind: VoiceKind): Promise<VoiceView> {
  const current = readVoiceSettings();
  if (current?.[kind]) {
    const next: VoiceSettings = { ...current, updatedAt: Date.now() };
    delete next[kind];
    await writeVoiceSettings(next);
    log.info(`${kind} 已停用`);
  }
  return getVoiceView();
}

/* ------------------------------- requests -------------------------------- */

const REQUEST_TIMEOUT_MS = 60_000;
export const MAX_SPEECH_CHARS = 4_000;
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

interface Endpoint {
  url: string;
  headers: Record<string, string>;
}

async function endpoint(
  config: SttSettings | TtsSettings,
  path: string,
  credentials: Record<string, string>,
): Promise<Endpoint> {
  const preset = voicePreset(config.preset);
  if (!preset) throw new VoiceError("语音服务厂商不存在，请重新配置。");
  const base = config.baseUrl ?? preset.baseUrl;
  if (!base) throw new VoiceError("缺少 Base URL。");
  const key = config.allowNoKey ? undefined : credentials.apiKey;
  if (!key && !config.allowNoKey) throw new VoiceError("缺少 API Key，请在模型设置 → 语音中填写。");
  return {
    url: `${base.replace(/\/+$/, "")}${path}`,
    headers: key ? { Authorization: `Bearer ${key}` } : {},
  };
}

function adapterError(error: unknown, action: string): VoiceError {
  if (error instanceof VoiceError) return error;
  const status = typeof (error as { status?: unknown }).status === "number"
    ? (error as { status: number }).status
    : 502;
  return new VoiceError((error as Error).message || `${action}失败`, status);
}

async function vendorError(response: Response, action: string): Promise<VoiceError> {
  let detail = "";
  try {
    const raw = await response.text();
    try {
      const body = JSON.parse(raw) as { error?: { message?: string } | string; message?: string; detail?: unknown };
      detail = typeof body.error === "string"
        ? body.error
        : body.error?.message ?? body.message ?? (typeof body.detail === "string" ? body.detail : "");
    } catch {
      detail = raw.slice(0, 200);
    }
  } catch {
    // ignore
  }
  const reason = response.status === 401 || response.status === 403
    ? "Key 无效或没有权限"
    : response.status === 404
      ? "接口或模型不存在，请检查 Base URL 和模型名"
      : response.status === 429
        ? "请求过于频繁或额度不足"
        : `厂商返回 ${response.status}`;
  return new VoiceError(`${action}失败：${reason}${detail ? `（${detail.trim().slice(0, 160)}）` : ""}`, 502);
}

function timeoutSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function networkError(error: unknown, action: string): VoiceError {
  if ((error as Error).name === "TimeoutError") return new VoiceError(`${action}超时，请稍后再试。`, 504);
  if ((error as Error).name === "AbortError") return new VoiceError(`${action}已取消。`, 499);
  return new VoiceError(`${action}失败：无法连接语音服务（${(error as Error).message}）`, 502);
}

const AUDIO_EXTENSIONS: Record<string, string> = {
  "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/webm": "webm",
  "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/m4a": "m4a", "audio/mpeg": "mp3", "audio/mp3": "mp3",
};

export interface SttRequestOptions {
  config?: SttSettings;
  /** Multi-field credentials from the settings dialog. */
  credentials?: Record<string, string>;
  /** Legacy single key; still accepted by tests and other callers. */
  apiKey?: string;
  signal?: AbortSignal;
}

export interface TtsRequestOptions {
  config?: TtsSettings;
  /** Multi-field credentials from the settings dialog. */
  credentials?: Record<string, string>;
  /** Legacy single key; still accepted by tests and other callers. */
  apiKey?: string;
  signal?: AbortSignal;
}

export async function transcribe(
  audio: Buffer,
  mimeType: string,
  options: SttRequestOptions = {},
): Promise<string> {
  const config = options.config ?? readVoiceSettings()?.stt;
  if (!config) throw new VoiceError("还没有配置语音识别模型。", 409);
  if (audio.length === 0) throw new VoiceError("没有录到声音。");
  if (audio.length > MAX_AUDIO_BYTES) throw new VoiceError("录音太长了，请分段说。", 413);
  const preset = voicePreset(config.preset);
  if (!preset) throw new VoiceError("语音服务厂商不存在，请重新配置。");
  const credentials = await resolveCredentials(preset, options.credentials);
  if (options.apiKey?.trim()) credentials.apiKey = options.apiKey.trim();
  const protocol = protocolFor(preset, "stt");

  if (protocol === "volc-asr") {
    const key = credentials.apiKey;
    if (!key) throw new VoiceError("缺少 API Key，请在模型设置 → 语音中填写。");
    const started = Date.now();
    try {
      const result = await transcribeVolc(audio, {
        apiKey: key,
        model: config.model,
        endpoint: config.baseUrl ?? preset.baseUrls?.stt ?? preset.baseUrl,
        resourceId: config.resourceId,
        language: config.language,
        signal: options.signal,
      });
      log.info(`transcribed ${(audio.length / 1024).toFixed(0)}KB by volc in ${formatDuration(Date.now() - started)}`);
      return result;
    } catch (error) {
      throw adapterError(error, "语音识别");
    }
  }

  if (protocol === "aliyun-asr") {
    if (!credentials.apiKey) throw new VoiceError("缺少 API Key，请在模型设置 → 语音中填写。");
    const started = Date.now();
    try {
      const result = await transcribeAliyun(audio, mimeType, {
        credentials: { apiKey: credentials.apiKey, workspaceId: credentials.workspaceId },
        model: config.model,
        language: config.language,
        endpoint: config.baseUrl,
        signal: options.signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      log.info(`transcribed ${(audio.length / 1024).toFixed(0)}KB by aliyun in ${formatDuration(Date.now() - started)}`);
      return result;
    } catch (error) {
      throw adapterError(error, "语音识别");
    }
  }

  if (protocol === "tencent-asr") {
    const started = Date.now();
    try {
      const result = await transcribeTencent(audio, mimeType, {
        credentials: { secretId: credentials.secretId ?? "", secretKey: credentials.secretKey ?? "" },
        model: config.model,
        endpoint: config.baseUrl,
        signal: options.signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      log.info(`transcribed ${(audio.length / 1024).toFixed(0)}KB by tencent in ${formatDuration(Date.now() - started)}`);
      return result;
    } catch (error) {
      throw adapterError(error, "语音识别");
    }
  }

  if (protocol === "baidu-asr") {
    const started = Date.now();
    try {
      const result = await transcribeBaidu(audio, mimeType, {
        credentials: { apiKey: credentials.apiKey ?? "", secretKey: credentials.secretKey ?? "" },
        model: config.model,
        language: config.language,
        endpoint: config.baseUrl,
        signal: options.signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      log.info(`transcribed ${(audio.length / 1024).toFixed(0)}KB by baidu in ${formatDuration(Date.now() - started)}`);
      return result;
    } catch (error) {
      throw adapterError(error, "语音识别");
    }
  }

  if (protocol === "iflytek-asr") {
    const started = Date.now();
    try {
      const result = await transcribeIflytek(audio, mimeType, {
        credentials: {
          appId: credentials.appId ?? "",
          apiKey: credentials.apiKey ?? "",
          apiSecret: credentials.apiSecret ?? "",
        },
        model: config.model,
        language: config.language,
        endpoint: config.baseUrl,
        signal: options.signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      log.info(`transcribed ${(audio.length / 1024).toFixed(0)}KB by iflytek in ${formatDuration(Date.now() - started)}`);
      return result;
    } catch (error) {
      throw adapterError(error, "语音识别");
    }
  }

  const type = mimeType.split(";")[0].trim().toLowerCase() || "audio/wav";
  const target = await endpoint(config, "/audio/transcriptions", credentials);
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(audio)], { type }), `speech.${AUDIO_EXTENSIONS[type] ?? "wav"}`);
  form.append("model", config.model);
  form.append("response_format", "json");
  if (config.language) form.append("language", config.language);
  const started = Date.now();
  let response: Response;
  try {
    response = await fetch(target.url, { method: "POST", headers: target.headers, body: form, signal: timeoutSignal(options.signal) });
  } catch (error) {
    throw networkError(error, "语音识别");
  }
  if (!response.ok) throw await vendorError(response, "语音识别");
  const raw = await response.text();
  let result = raw;
  try {
    const body = JSON.parse(raw) as { text?: unknown };
    result = typeof body.text === "string" ? body.text : "";
  } catch {
    // Some servers answer text/plain.
  }
  log.info(`transcribed ${(audio.length / 1024).toFixed(0)}KB in ${formatDuration(Date.now() - started)}`);
  return result.trim();
}

export async function synthesize(
  input: string,
  options: TtsRequestOptions = {},
): Promise<{ audio: Buffer; mimeType: string }> {
  const config = options.config ?? readVoiceSettings()?.tts;
  if (!config) throw new VoiceError("还没有配置语音合成模型。", 409);
  const content = input.trim().slice(0, MAX_SPEECH_CHARS);
  if (!content) throw new VoiceError("没有可以朗读的文字。");
  const preset = voicePreset(config.preset);
  if (!preset) throw new VoiceError("语音服务厂商不存在，请重新配置。");
  const credentials = await resolveCredentials(preset, options.credentials);
  if (options.apiKey?.trim()) credentials.apiKey = options.apiKey.trim();
  const protocol = protocolFor(preset, "tts");

  if (protocol === "system") {
    const started = Date.now();
    try {
      const result = await synthesizeSystemSpeech(content, {
        voice: config.voice,
        speed: config.speed,
        signal: options.signal,
      });
      log.info(`synthesized ${content.length} chars by system in ${formatDuration(Date.now() - started)}`);
      return result;
    } catch (error) {
      throw adapterError(error, "语音合成");
    }
  }

  if (protocol === "volc-tts") {
    if (!credentials.apiKey) throw new VoiceError("缺少 API Key，请在模型设置 → 语音中填写。");
    const started = Date.now();
    try {
      const result = await synthesizeVolcTts(content, {
        apiKey: credentials.apiKey,
        model: config.model,
        voice: config.voice,
        speed: config.speed,
        endpoint: config.baseUrl,
        signal: options.signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      log.info(`synthesized ${content.length} chars by volc in ${formatDuration(Date.now() - started)}`);
      return result;
    } catch (error) {
      throw adapterError(error, "语音合成");
    }
  }

  if (protocol === "aliyun-tts") {
    if (!credentials.apiKey) throw new VoiceError("缺少 API Key，请在模型设置 → 语音中填写。");
    const started = Date.now();
    try {
      const result = await synthesizeAliyunTts(content, {
        credentials: { apiKey: credentials.apiKey, workspaceId: credentials.workspaceId },
        model: config.model,
        voice: config.voice,
        speed: config.speed,
        endpoint: config.baseUrl,
        signal: options.signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      log.info(`synthesized ${content.length} chars by aliyun in ${formatDuration(Date.now() - started)}`);
      return result;
    } catch (error) {
      throw adapterError(error, "语音合成");
    }
  }

  if (protocol === "tencent-tts") {
    const started = Date.now();
    try {
      const result = await synthesizeTencent(content, {
        credentials: { secretId: credentials.secretId ?? "", secretKey: credentials.secretKey ?? "" },
        model: config.model,
        voice: config.voice,
        speed: config.speed,
        endpoint: config.baseUrl,
        signal: options.signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      log.info(`synthesized ${content.length} chars by tencent in ${formatDuration(Date.now() - started)}`);
      return result;
    } catch (error) {
      throw adapterError(error, "语音合成");
    }
  }

  if (protocol === "baidu-tts") {
    const started = Date.now();
    try {
      const result = await synthesizeBaidu(content, {
        credentials: { apiKey: credentials.apiKey ?? "", secretKey: credentials.secretKey ?? "" },
        model: config.model,
        voice: config.voice,
        speed: config.speed,
        endpoint: config.baseUrl,
        signal: options.signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      log.info(`synthesized ${content.length} chars by baidu in ${formatDuration(Date.now() - started)}`);
      return result;
    } catch (error) {
      throw adapterError(error, "语音合成");
    }
  }

  if (protocol === "iflytek-tts") {
    const started = Date.now();
    try {
      const result = await synthesizeIflytek(content, {
        credentials: {
          appId: credentials.appId ?? "",
          apiKey: credentials.apiKey ?? "",
          apiSecret: credentials.apiSecret ?? "",
        },
        model: config.model,
        voice: config.voice,
        speed: config.speed,
        endpoint: config.baseUrl,
        signal: options.signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      log.info(`synthesized ${content.length} chars by iflytek in ${formatDuration(Date.now() - started)}`);
      return result;
    } catch (error) {
      throw adapterError(error, "语音合成");
    }
  }

  if (protocol === "minimax-tts") {
    const started = Date.now();
    try {
      const result = await synthesizeMinimax(content, {
        credentials: {
          apiKey: credentials.apiKey ?? "",
          groupId: credentials.groupId ?? "",
        },
        model: config.model,
        voice: config.voice,
        speed: config.speed,
        endpoint: config.baseUrl,
        signal: options.signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
      log.info(`synthesized ${content.length} chars by minimax in ${formatDuration(Date.now() - started)}`);
      return result;
    } catch (error) {
      throw adapterError(error, "语音合成");
    }
  }

  const target = await endpoint(config, "/audio/speech", credentials);
  let response: Response;
  try {
    response = await fetch(target.url, {
      method: "POST",
      headers: { ...target.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: config.model,
        input: content,
        voice: config.voice,
        response_format: "mp3",
        ...(config.speed ? { speed: config.speed } : {}),
      }),
      signal: timeoutSignal(options.signal),
    });
  } catch (error) {
    throw networkError(error, "语音合成");
  }
  if (!response.ok) throw await vendorError(response, "语音合成");
  const mimeType = response.headers.get("content-type")?.split(";")[0].trim() || "audio/mpeg";
  if (mimeType.includes("json")) throw new VoiceError("语音合成失败：厂商没有返回音频。", 502);
  const audio = Buffer.from(await response.arrayBuffer());
  if (audio.length === 0) throw new VoiceError("语音合成失败：返回的音频为空。", 502);
  return { audio, mimeType };
}

/** One second of 16 kHz silence, used to check an STT endpoint without a microphone. */
export function silentWav(seconds = 1, sampleRate = 16_000): Buffer {
  const samples = Math.round(seconds * sampleRate);
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(samples * 2, 40);
  return buffer;
}
