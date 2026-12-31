import { useEffect, useMemo, useState } from "react";
import {
  AudioLines,
  Check,
  ChevronDown,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  LoaderCircle,
  Mic,
  Play,
  RefreshCw,
  Volume2,
} from "lucide-react";
import * as api from "../api";
import { useVoiceCatalog, voiceChoices } from "../voice/catalog";
import { playClip } from "../voice/player";
import { unlockAudio } from "../voice/audio";
import type { SttSettings, TtsSettings, VoiceCatalog, VoiceKind, VoicePreset, VoiceView } from "../types";

const MODEL_LABELS: Record<string, string> = {
  bigmodel: "Seed-ASR", "doubao-seed-tts-3.0": "Seed TTS 3.0",
  "16k_zh": "普通话 · 16k_zh", "16k_zh_dialect": "中文方言 · 16k_zh_dialect", "16k_en": "英语 · 16k_en",
  "1537": "普通话 · 1537", "1737": "英语 · 1737", "1637": "粤语 · 1637", "1837": "四川话 · 1837",
};

const LANGUAGES = [
  { id: "", label: "自动识别" },
  { id: "zh", label: "中文" },
  { id: "en", label: "English" },
  { id: "ja", label: "日本語" },
  { id: "ko", label: "한국어" },
  { id: "yue", label: "粤语" },
];

const COPY: Record<VoiceKind, { title: string; description: string; icon: typeof Mic }> = {
  stt: {
    title: "语音识别",
    description: "把你说的话转成文字：用于输入框的语音输入，以及实时对话里听懂你。",
    icon: Mic,
  },
  tts: {
    title: "语音合成",
    description: "把 Yours 的回复读出来：实时对话里 Yours 用这个声音和你说话。",
    icon: Volume2,
  },
};

function catalogStatus(preset: VoicePreset, catalog: VoiceCatalog | undefined, ready: boolean, loading: boolean) {
  if (loading) return "正在获取…";
  if (!ready) return preset.custom ? "填写服务地址和凭证后可获取列表" : "填写 API Key 后自动获取列表";
  if (!catalog) return "可从服务获取列表";
  if (catalog.warning) return catalog.warning + (preset.id === "custom" ? "可在高级设置中填写 ID。" : "仍可使用内置选项。");
  const counts = [];
  if (catalog.models.length) counts.push(`${catalog.models.length} 个在线模型`);
  if (catalog.voices.length) counts.push(`${catalog.voices.length} 个${preset.keyless ? "本机" : "账号"}音色`);
  return counts.join(" · ") || "使用内置选项";
}

function VoiceCard({
  kind,
  view,
  onChanged,
}: {
  kind: VoiceKind;
  view: VoiceView;
  onChanged: (view: VoiceView) => void;
}) {
  const saved = view.settings?.[kind] as (SttSettings & TtsSettings) | undefined;
  const presets = useMemo(() => view.presets.filter((preset) => preset.kinds.includes(kind)), [view.presets, kind]);
  const [presetId, setPresetId] = useState(saved?.preset ?? presets[0]?.id ?? "");
  const preset = presets.find((item) => item.id === presetId) ?? presets[0];
  const options = kind === "stt" ? preset?.stt : preset?.tts;
  const [baseUrl, setBaseUrl] = useState(saved?.baseUrl ?? "");
  const [selectedModel, setSelectedModel] = useState<string | undefined>(saved?.model);
  const [selectedVoice, setSelectedVoice] = useState<string | undefined>(saved?.voice);
  const [language, setLanguage] = useState(saved?.language ?? "");
  const [resourceId, setResourceId] = useState(saved?.resourceId ?? "");
  const [speed, setSpeed] = useState(saved?.speed ?? 1);
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [showFields, setShowFields] = useState<Record<string, boolean>>({});
  const [allowNoKey, setAllowNoKey] = useState(saved?.allowNoKey ?? Boolean(preset?.keylessDefault));
  const [advanced, setAdvanced] = useState(Boolean(saved?.baseUrl && !preset?.custom));
  const [busy, setBusy] = useState<"save" | "test" | "clear" | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const { type, ready, catalog, loading, refresh } = useVoiceCatalog(
    preset, kind, credentials.apiKey?.trim() ?? "", baseUrl.trim(), allowNoKey,
  );
  const defaults = options?.models ?? [];
  const live = catalog?.models ?? [];
  const extraModels = defaults.filter(id => !live.includes(id));
  const models = [...live, ...extraModels];
  const model = selectedModel ?? defaults.find(id => live.includes(id)) ?? models[0] ?? "";
  const voices = kind === "tts" && preset ? voiceChoices(preset, model, catalog?.voices) : [];
  const voice = selectedVoice ?? voices[0]?.id ?? "";
  const fixedModel = ["system", "tencent-tts", "baidu-tts", "iflytek-asr", "iflytek-tts"].includes(preset?.protocols?.[kind] ?? "");
  const incomplete = !model.trim() || (kind === "tts" && !voice.trim());

  const changeVoice = (id: string) => {
    if (model) setSelectedModel(model);
    setSelectedVoice(id);
    setMessage(null);
  };

  const changeModel = (id: string) => {
    setSelectedModel(id);
    if (id !== model && kind === "tts" && (preset.tts?.voices.length || catalog?.voices.length)) setSelectedVoice(undefined);
    setMessage(null);
  };

  const choosePreset = (next: VoicePreset) => {
    if (next.id === presetId) return;
    setPresetId(next.id);
    const same = saved?.preset === next.id;
    setSelectedModel(same ? saved.model : undefined);
    setSelectedVoice(same ? saved.voice : undefined);
    setBaseUrl(same ? saved?.baseUrl ?? "" : "");
    setResourceId(same ? saved?.resourceId ?? "" : "");
    setAllowNoKey(same ? Boolean(saved?.allowNoKey) : Boolean(next.keylessDefault));
    setAdvanced(Boolean(same && saved.baseUrl && !next.custom));
    setCredentials({});
    setShowFields({});
    setMessage(null);
  };

  const input = (): Record<string, unknown> => {
    const filled = preset.custom && allowNoKey ? {} : Object.fromEntries(
      Object.entries(credentials)
        .map(([key, value]) => [key, value.trim()])
        .filter(([, value]) => value),
    );
    return {
      preset: presetId,
      model: model.trim(),
      ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
      ...(Object.keys(filled).length ? { credentials: filled } : {}),
      ...(preset?.custom ? { allowNoKey } : {}),
      ...(kind === "stt" && preset?.stt?.resourceId && resourceId.trim() ? { resourceId: resourceId.trim() } : {}),
      ...(kind === "stt" ? { language } : { voice: voice.trim(), speed }),
    };
  };

  const save = async () => {
    setBusy("save");
    setMessage(null);
    try {
      const next = await api.saveVoice(kind, input());
      setSelectedModel(model.trim());
      setSelectedVoice(voice.trim());
      setCredentials({});
      setShowFields({});
      onChanged(next);
      setMessage({ tone: "ok", text: "已保存并启用" });
    } catch (error) {
      setMessage({ tone: "error", text: (error as Error).message || "保存失败" });
    } finally {
      setBusy(null);
    }
  };

  const test = async () => {
    if (kind === "tts") unlockAudio();
    setBusy("test");
    setMessage(null);
    try {
      const result = await api.testVoice(kind, input());
      if (kind === "tts" && result.audio) {
        setMessage({ tone: "ok", text: "连接正常，正在试听…" });
        await playClip(result.audio);
        setMessage({ tone: "ok", text: "试听完成；点「保存并启用」后才会生效" });
      } else {
        setMessage({ tone: "ok", text: "连接正常，识别接口可用；点「保存并启用」后才会生效" });
      }
    } catch (error) {
      setMessage({ tone: "error", text: (error as Error).message || "测试失败" });
    } finally {
      setBusy(null);
    }
  };

  const clear = async () => {
    setBusy("clear");
    setMessage(null);
    try {
      onChanged(await api.clearVoice(kind));
      setMessage({ tone: "ok", text: "已停用" });
    } catch (error) {
      setMessage({ tone: "error", text: (error as Error).message || "停用失败" });
    } finally {
      setBusy(null);
    }
  };

  if (!preset) return null;
  const activePreset = saved?.preset === presetId;
  const enabled = activePreset && view.capabilities[kind];
  const Icon = COPY[kind].icon;

  return (
    <section className={`voice-card${enabled ? " is-enabled" : ""}`} aria-labelledby={`voice-${kind}-title`}>
      <header className="voice-card-head">
        <span className="voice-card-icon"><Icon size={16} /></span>
        <div>
          <h3 id={`voice-${kind}-title`}>{COPY[kind].title}</h3>
          <p>{COPY[kind].description}</p>
        </div>
        <span className={`voice-card-state${enabled ? " is-on" : ""}`}>
          {enabled ? <><Check size={12} /> 已启用</> : activePreset ? "缺少 Key" : "未配置"}
        </span>
      </header>

      <div className="voice-presets" role="radiogroup" aria-label={`${COPY[kind].title}厂商`}>
        {presets.map((item) => (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={item.id === presetId}
            className={`voice-preset${item.id === presetId ? " is-active" : ""}`}
            disabled={busy !== null}
            onClick={() => choosePreset(item)}
          >
            {item.name}
          </button>
        ))}
      </div>
      {preset.hint && <div className="settings-hint">{preset.hint}</div>}

      {!preset.keyless && preset.key.fields.map((field) => {
        const value = credentials[field.key] ?? "";
        const visible = Boolean(showFields[field.key]);
        const helpUrl = field.helpUrl ?? (field.key === "apiKey" ? preset.keyUrl : undefined);
        const optional = field.optional || (preset.custom && allowNoKey);
        const placeholder = field.configured
          ? `已保存 ${field.hint ?? ""}，留空继续使用`
          : optional
            ? `${field.placeholder ?? field.label}，可留空`
            : field.placeholder ?? `粘贴${field.label}`;
        return (
          <label className="settings-field" key={field.key}>
            <span className="settings-label">
              <KeyRound size={13} />
              {field.label}
              {helpUrl && (
                <a className="settings-key-link" href={helpUrl} target="_blank" rel="noreferrer">
                  去获取 <ExternalLink size={11} />
                </a>
              )}
            </span>
            <span className="settings-input-row">
              <input
                type={field.secret && !visible ? "password" : "text"}
                disabled={preset.custom && allowNoKey}
                value={value}
                onChange={(event) => setCredentials((current) => ({ ...current, [field.key]: event.target.value }))}
                placeholder={placeholder}
                autoComplete="off"
                spellCheck={false}
              />
              {field.secret && (
                <button
                  type="button"
                  className="settings-input-action"
                  onClick={() => setShowFields((current) => ({ ...current, [field.key]: !current[field.key] }))}
                  aria-label={visible ? `隐藏${field.label}` : `显示${field.label}`}
                >
                  {visible ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              )}
            </span>
          </label>
        );
      })}

      {preset.custom && (
        <>
          <label className="settings-field">
            <span className="settings-label">Base URL</span>
            <input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder={preset.baseUrl ?? "https://your-gateway.example/v1"} spellCheck={false} />
          </label>
          <label className="settings-check">
            <input type="checkbox" checked={allowNoKey} onChange={(event) => setAllowNoKey(event.target.checked)} />
            这是无需 Key 的本地服务
          </label>
        </>
      )}

      {type && (
        <div className="voice-catalog">
          <span role="status">{catalogStatus(preset, catalog, ready, loading)}</span>
          <button type="button" className="settings-advanced-toggle" onClick={() => void refresh()} disabled={!ready || loading || busy !== null}>
            <RefreshCw size={13} className={loading ? "spin" : ""} />
            {catalog ? "刷新" : "获取"}{type === "voices" ? "音色" : type === "both" ? "模型和音色" : "模型"}
          </button>
        </div>
      )}
      <div className="voice-grid">
        {!fixedModel && (models.length > 1 || (models.length > 0 && !models.includes(model))) && (
          <label className="settings-field">
            <span className="settings-label">模型</span>
            <select value={model} onChange={event => changeModel(event.target.value)}>
              {!models.includes(model) && <option value={model}>{model || "选择模型"}</option>}
              {live.length > 0 && <optgroup label="服务返回">{live.map(id => <option key={id} value={id}>{MODEL_LABELS[id] ?? id}</option>)}</optgroup>}
              {extraModels.length > 0 && <optgroup label="内置选项">{extraModels.map(id => <option key={id} value={id}>{MODEL_LABELS[id] ?? id}</option>)}</optgroup>}
            </select>
          </label>
        )}
        {kind === "stt" && preset.stt?.languages && (
          <label className="settings-field">
            <span className="settings-label">识别语言</span>
            <select value={language} onChange={(event) => setLanguage(event.target.value)}>
              {LANGUAGES.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </label>
        )}
        {kind === "tts" && voices.length > 0 && (
          <label className="settings-field">
            <span className="settings-label">音色</span>
            <select value={voice} onChange={event => changeVoice(event.target.value)}>
              {!voices.some(v => v.id === voice) && <option value={voice}>{voice || "选择音色"}</option>}
              {voices.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </label>
        )}
      </div>
      {models.length === 1 && model === models[0] && !fixedModel && (
        <div className="voice-model-info">当前模型：{MODEL_LABELS[model] ?? model}</div>
      )}
      {(!models.length || (kind === "tts" && !voices.length)) && !advanced && (
        <div className="voice-model-info">{!models.length ? "未获取到模型" : "此模型没有预设音色"}，可在高级设置中填写 ID。</div>
      )}
      <div className="settings-advanced">
        <button type="button" className="settings-advanced-toggle" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
          <ChevronDown size={14} className={advanced ? "is-open" : ""} /> 高级设置
        </button>
        {advanced && (
          <>
            {!preset.custom && !preset.keyless && (
              <label className="settings-field">
                <span className="settings-label">{kind === "stt" && preset.protocols?.stt === "volc-asr" ? "识别端点（可选）" : "Base URL（可选）"}</span>
                <input value={baseUrl} onChange={event => setBaseUrl(event.target.value)} placeholder={preset.baseUrls?.[kind] ?? preset.baseUrl} spellCheck={false} />
              </label>
            )}
            <div className="voice-grid">
              {!fixedModel && (
                <label className="settings-field">
                  <span className="settings-label">模型 ID</span>
                  <input value={model} onChange={event => changeModel(event.target.value)} placeholder="手动填写模型 ID" spellCheck={false} />
                </label>
              )}
              {kind === "tts" && (
                <label className="settings-field">
                  <span className="settings-label">音色 ID</span>
                  <input value={voice} onChange={event => changeVoice(event.target.value)} placeholder="手动填写音色 ID" spellCheck={false} />
                </label>
              )}
              {kind === "stt" && preset.stt?.resourceId && (
                <label className="settings-field">
                  <span className="settings-label">资源 ID</span>
                  <input value={resourceId} onChange={event => setResourceId(event.target.value)} placeholder="volc.seedasr.sauc.duration" spellCheck={false} />
                </label>
              )}
            </div>
          </>
        )}
      </div>
      {kind === "tts" && preset.tts?.speed && (
        <label className="settings-field voice-speed">
          <span className="settings-label">语速 <span className="settings-count">{speed.toFixed(2)}×</span></span>
          <input type="range" min={0.5} max={2} step={0.05} value={speed} onChange={(event) => setSpeed(Number(event.target.value))} />
        </label>
      )}

      {message && <div className={message.tone === "ok" ? "voice-message" : "settings-error"} role="status">{message.text}</div>}

      <div className="voice-card-actions">
        {activePreset && (
          <button type="button" className="settings-reset" onClick={() => void clear()} disabled={busy !== null}>
            停用
          </button>
        )}
        <span className="voice-card-spacer" />
        <button type="button" className="btn-secondary" onClick={() => void test()} disabled={busy !== null || incomplete}>
          {busy === "test" ? <LoaderCircle size={14} className="spin" /> : kind === "tts" ? <Play size={14} /> : <AudioLines size={14} />}
          {kind === "tts" ? "试听" : "测试连接"}
        </button>
        <button type="button" className="btn-primary" onClick={() => void save()} disabled={busy !== null || incomplete}>
          {busy === "save" ? "保存中…" : "保存并启用"}
        </button>
      </div>
    </section>
  );
}

export function VoiceSettings({ onChanged, onClose }: { onChanged: (view: VoiceView) => void; onClose: () => void }) {
  const [view, setView] = useState<VoiceView | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getVoice()
      .then((next) => {
        if (!cancelled) setView(next);
      })
      .catch((caught: Error) => {
        if (!cancelled) setError(caught.message || "无法读取语音设置");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const changed = (next: VoiceView) => {
    setView(next);
    onChanged(next);
  };

  const capabilities = view?.capabilities ?? { stt: false, tts: false };
  const features = [
    { label: "语音输入", on: capabilities.stt, need: "需要语音识别" },
    { label: "实时语音对话", on: capabilities.stt && capabilities.tts, need: "需要识别 + 合成" },
  ];

  return (
    <>
      <div className="voice-settings">
        {error && <div className="settings-error">{error}</div>}
        {!view && !error ? (
          <div className="settings-loading">
            <LoaderCircle size={16} className="spin" />
            正在读取语音设置…
          </div>
        ) : view ? (
          <>
            <div className="voice-features">
              {features.map((feature) => (
                <span key={feature.label} className={`voice-feature${feature.on ? " is-on" : ""}`}>
                  {feature.on ? <Check size={13} /> : <span className="voice-feature-dot" />}
                  {feature.label}
                  {!feature.on && <small>{feature.need}</small>}
                </span>
              ))}
            </div>
            <p className="voice-settings-intro">
              语音输入只需配置识别。开启实时对话还需配置合成，两者可以使用不同厂商。
            </p>
            <VoiceCard kind="stt" view={view} onChanged={changed} />
            <VoiceCard kind="tts" view={view} onChanged={changed} />
          </>
        ) : null}
      </div>
      <footer className="settings-foot">
        <div className="settings-foot-info">
          <span className="settings-fetch-hint">同一厂商的识别和合成共用凭证。获取列表不会保存设置。</span>
        </div>
        <div className="settings-actions">
          <button type="button" className="btn-secondary" onClick={onClose}>完成</button>
        </div>
      </footer>
    </>
  );
}
