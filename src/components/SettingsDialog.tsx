import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  LoaderCircle,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import * as api from "../api";
import type {
  ModelOption,
  ProviderPreset,
  SettingsCustomApi,
  SettingsView,
  StoredModel,
  VoiceView,
} from "../types";
import { VoiceSettings } from "./VoiceSettings";

const CUSTOM_APIS: SettingsCustomApi[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
];

const API_LABELS: Record<SettingsCustomApi, string> = {
  "openai-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
};

const PROTOCOL_LABELS: Record<string, string> = {
  "openai-completions": "OpenAI 兼容",
  "openai-responses": "Responses",
  "anthropic-messages": "Messages",
  "google-generative-ai": "Gemini",
  "mistral-conversations": "Mistral",
  "bedrock-converse-stream": "Bedrock",
  "google-vertex": "Vertex",
  "azure-openai-responses": "Azure",
  "openai-codex-responses": "Codex",
};

const CONTEXT_PRESETS = [
  { label: "32K", value: 32_000 },
  { label: "64K", value: 64_000 },
  { label: "128K", value: 128_000 },
  { label: "200K", value: 200_000 },
  { label: "256K", value: 256_000 },
  { label: "1M", value: 1_000_000 },
];

const GROUP_ORDER: ProviderPreset["group"][] = [
  "国内",
  "国际",
  "聚合网关",
  "云平台",
  "登录方式",
  "自定义与本地",
];

function numberText(value: number | undefined) {
  return value ? String(value) : "";
}

function parseNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : Number.NaN;
}

/** Saved models written before multi-model support only have the top-level fields. */
function savedModelsOf(saved: {
  model: string;
  modelLabel?: string;
  modelApi?: string;
  contextWindow?: number;
  maxTokens?: number;
  models?: StoredModel[];
}): StoredModel[] {
  if (saved.models?.length) return saved.models;
  return [
    {
      id: saved.model,
      label: saved.modelLabel,
      api: saved.modelApi,
      contextWindow: saved.contextWindow,
      maxTokens: saved.maxTokens,
    },
  ];
}

function unavailable(preset: ProviderPreset) {
  return preset.needsExtra || (preset.oauthOnly && !preset.credentialType);
}

function optionFromStored(model: StoredModel): ModelOption {
  return {
    id: model.id,
    name: model.label ?? model.id,
    api: model.api,
    contextWindow: model.contextWindow ?? 0,
    maxTokens: model.maxTokens ?? 0,
    reasoning: false,
    source: "live",
    known: false,
    saved: true,
  };
}

/** A catalog-only load or a failed refresh must not undo a saved vendor name. */
function mergeOptions(options: ModelOption[], enabled: ModelOption[]): ModelOption[] {
  const remaining = new Map(enabled.map((model) => [model.id, model]));
  const merged = options.map((model) => {
    const previous = remaining.get(model.id);
    remaining.delete(model.id);
    if (model.source === "catalog" && previous?.name && previous.name !== model.id) {
      return { ...model, name: previous.name };
    }
    return model;
  });
  // Keep enabled models selectable even if a new list omits them.
  return [...merged, ...remaining.values()];
}

/** Vendors occasionally report max output above the context; keep the pair usable. */
function consistentLimits(model: ModelOption) {
  const contextWindow = model.contextWindow > 0 ? model.contextWindow : undefined;
  const maxTokens =
    model.maxTokens > 0
      ? contextWindow
        ? Math.min(model.maxTokens, contextWindow)
        : model.maxTokens
      : undefined;
  return { contextWindow, maxTokens };
}

export function SettingsDialog({
  open,
  initialTab = "model",
  onClose,
  onSaved,
  onVoiceChanged,
}: {
  open: boolean;
  initialTab?: "model" | "voice";
  onClose: () => void;
  onSaved: (view: SettingsView) => void;
  onVoiceChanged: (view: VoiceView) => void;
}) {
  const [tab, setTab] = useState<"model" | "voice">(initialTab);
  const [vision, setVision] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);
  const [view, setView] = useState<SettingsView | null>(null);
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const [presetId, setPresetId] = useState("");
  const [apiProtocol, setApiProtocol] = useState<SettingsCustomApi>("openai-completions");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [modelId, setModelId] = useState("");
  const [models, setModels] = useState<ModelOption[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [modelQuery, setModelQuery] = useState("");
  const [contextWindow, setContextWindow] = useState("");
  const [maxTokens, setMaxTokens] = useState("");
  const [allowNoKey, setAllowNoKey] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [providerQuery, setProviderQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [listing, setListing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const listRequest = useRef(0);

  const preset = useMemo(
    () => presets.find((item) => item.id === presetId) ?? null,
    [presets, presetId],
  );
  const selectedModel = useMemo(
    () => models.find((model) => model.id === modelId.trim()) ?? null,
    [models, modelId],
  );

  const currentProvider =
    view?.runtime?.mode === "custom" ? "custom" : view?.runtime?.providerId ?? "";

  const endpoint = baseUrl.trim().replace(/\/+$/, "");
  const sameEndpoint = !preset?.custom || endpoint === view?.settings?.baseUrl;
  const hasStoredKey = preset?.custom
    ? (preset.baseUrl === endpoint && preset.hasKey) ||
      (sameEndpoint && currentProvider === "custom" && view?.key.stored)
    : Boolean(preset?.hasKey);
  const hasAmbientKey = Boolean(preset?.credentialType) ||
    (!preset?.custom && Boolean(view?.key.configured) && currentProvider === preset?.provider);
  const currentKeyHint =
    sameEndpoint && view && preset && view.settings?.provider === preset.provider ? view.key.hint : null;
  const keyAvailable = hasStoredKey || hasAmbientKey || Boolean(apiKey.trim());
  const disabled = preset ? unavailable(preset) : true;
  const useLogin = preset?.oauthOnly || preset?.credentialType === "oauth";

  const applyPreset = useCallback((next: ProviderPreset, loadCatalog: boolean) => {
    setPresetId(next.id);
    setApiProtocol(
      CUSTOM_APIS.includes(next.protocol as SettingsCustomApi)
        ? (next.protocol as SettingsCustomApi)
        : "openai-completions",
    );
    setBaseUrl(next.baseUrl ?? "");
    setModels([]);
    setModelQuery("");
    setModelId("");
    setSelectedIds([]);
    setContextWindow("");
    setMaxTokens("");
    setVision(undefined);
    setAllowNoKey(Boolean(next.keylessDefault));
    setAdvanced(false);
    setError(null);
    setWarning(null);
    setNotice(null);
    setApiKey("");
    setShowKey(false);

    const request = ++listRequest.current;
    setListing(false);
    if (loadCatalog && !next.custom && !unavailable(next)) {
      api
        .listProviderModels({ provider: next.provider, catalogOnly: true })
        .then((result) => {
          if (request !== listRequest.current) return;
          setModels(result.models);
        })
        .catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setWarning(null);
    setNotice(null);
    Promise.all([api.getSettings(), api.getProviderPresets()])
      .then(([settingsView, providerList]) => {
        if (cancelled) return;
        setView(settingsView);
        setPresets(providerList);

        const saved = settingsView.settings;
        const usable = providerList.filter((item) => !unavailable(item));
        const runtime = settingsView.runtime;
        let match: ProviderPreset | undefined;
        if (saved) {
          if (saved.provider === "custom") {
            match =
              providerList.find(
                (item) =>
                  item.custom &&
                  item.baseUrl === saved.baseUrl &&
                  item.protocol === (saved.api ?? "openai-completions"),
              ) ?? providerList.find((item) => item.id === "custom");
          } else {
            match = providerList.find((item) => item.provider === saved.provider);
          }
        } else if (runtime) {
          const current =
            runtime.mode === "custom"
              ? "custom"
              : runtime.providerId;
          match = providerList.find((item) => item.provider === current);
        }
        const chosen = match ?? usable[0] ?? providerList[0];
        if (chosen) applyPreset(chosen, !saved);

        if (!saved && runtime) {
          setModelId(runtime.modelId);
          setSelectedIds([runtime.modelId]);
          const override =
            runtime.hasEndpointOverride && runtime.baseUrl &&
            runtime.baseUrl !== chosen?.baseUrl
              ? runtime.baseUrl
              : "";
          if (override) {
            setBaseUrl(override);
            setAdvanced(true);
          }
        }

        if (saved) {
          const savedModels = savedModelsOf(saved).map(optionFromStored);
          setModels(savedModels);
          setPresetId(
            chosen?.id ??
              (saved.provider === "custom" ? "custom" : saved.provider),
          );
          setApiProtocol(saved.api ?? (CUSTOM_APIS.includes(chosen?.protocol as SettingsCustomApi)
            ? (chosen?.protocol as SettingsCustomApi)
            : "openai-completions"));
          setBaseUrl(saved.baseUrl ?? chosen?.baseUrl ?? "");
          setModelId(saved.model);
          setSelectedIds(savedModels.map((model) => model.id));
          setContextWindow(numberText(saved.contextWindow));
          setMaxTokens(numberText(saved.maxTokens));
          setVision(saved.vision);
          setAllowNoKey(Boolean(saved.allowNoKey));
          setAdvanced(Boolean(saved.baseUrl));
          if (chosen && !chosen.custom) {
            const request = ++listRequest.current;
            api
              .listProviderModels({ provider: chosen.provider, catalogOnly: true })
              .then((result) => {
                if (request === listRequest.current) {
                  setModels(mergeOptions(result.models, savedModels));
                }
              })
              .catch(() => undefined);
          }
        }
      })
      .catch((value: unknown) => {
        if (!cancelled) setError((value as Error).message || "无法读取模型设置");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, applyPreset]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const grouped = GROUP_ORDER.map((group) => ({
    group,
    items: presets.filter(
      (item) =>
        item.group === group &&
        (!providerQuery.trim() ||
          item.name.toLowerCase().includes(providerQuery.trim().toLowerCase()) ||
          item.id.toLowerCase().includes(providerQuery.trim().toLowerCase())),
    ),
  })).filter((entry) => entry.items.length > 0);

  const filteredModels = models.filter(
    (model) =>
      !modelQuery.trim() ||
      model.id.toLowerCase().includes(modelQuery.trim().toLowerCase()) ||
      model.name.toLowerCase().includes(modelQuery.trim().toLowerCase()),
  );

  const setActiveModel = (model: ModelOption) => {
    const { contextWindow: context, maxTokens: output } = consistentLimits(model);
    setModelId(model.id);
    setContextWindow(context ? String(context) : "");
    setMaxTokens(output ? String(output) : "");
    const previous = view?.settings ? savedModelsOf(view.settings).find((entry) => entry.id === model.id) : undefined;
    setVision(previous?.vision);
    setSelectedIds((ids) => (ids.includes(model.id) ? ids : [...ids, model.id]));
  };

  /** Lowering the context below the current output limit clears the inherited output. */
  const changeContext = (value: string) => {
    setContextWindow(value);
    const context = Number(value);
    const output = Number(maxTokens);
    if (
      value.trim() &&
      Number.isSafeInteger(context) &&
      context > 0 &&
      maxTokens.trim() &&
      Number.isSafeInteger(output) &&
      output > context
    ) {
      setMaxTokens("");
    }
  };

  const toggleModel = (model: ModelOption) => {
    if (selectedIds.includes(model.id)) {
      const next = selectedIds.filter((id) => id !== model.id);
      setSelectedIds(next);
      if (modelId === model.id) {
        if (next[0]) {
          const fallback = models.find((item) => item.id === next[0]);
          if (fallback) {
            const limits = consistentLimits(fallback);
            setModelId(fallback.id);
            setContextWindow(limits.contextWindow ? String(limits.contextWindow) : "");
            setMaxTokens(limits.maxTokens ? String(limits.maxTokens) : "");
          }
        } else {
          setModelId("");
          setContextWindow("");
          setMaxTokens("");
        }
      }
      return;
    }
    setSelectedIds([...selectedIds, model.id]);
    if (!modelId) setActiveModel(model);
  };

  const selectAllModels = () => {
    setSelectedIds(models.map((model) => model.id));
    if (!modelId && models[0]) {
      setModelId(models[0].id);
    }
  };

  const clearModels = () => {
    setSelectedIds([]);
    setModelId("");
    setContextWindow("");
    setMaxTokens("");
  };

  const fetchModels = async () => {
    if (!preset) return;
    setListing(true);
    setError(null);
    setWarning(null);
    setNotice(null);
    const request = ++listRequest.current;
    try {
      const result = await api.listProviderModels({
        provider: preset.provider,
        api: preset.custom ? apiProtocol : undefined,
        catalogOnly: !preset.supportsLive,
        baseUrl: (baseUrl.trim() || preset.baseUrl) || undefined,
        apiKey: apiKey.trim() || undefined,
        allowNoKey: preset.custom ? allowNoKey : undefined,
      });
      if (request !== listRequest.current) return;
      const enabled = models.filter((model) => selectedIds.includes(model.id));
      setModels(mergeOptions(result.models, enabled));
      setWarning(result.warning ?? null);
      if (
        modelId &&
        result.models.length > 0 &&
        !result.models.some((model) => model.id === modelId)
      ) {
        setNotice(`当前模型 ${modelId} 不在返回列表中，仍可手动沿用。`);
      }
    } catch (value) {
      if (request !== listRequest.current) return;
      setError((value as Error).message || "获取模型列表失败");
    } finally {
      if (request === listRequest.current) setListing(false);
    }
  };

  const save = async () => {
    if (!preset) return;
    if (disabled) {
      setError("该厂商需要在 .env 中配置账号信息，暂不支持在界面保存。");
      return;
    }
    const chosenModel = modelId.trim();
    if (!chosenModel) {
      setError("请选择或填写模型 ID。");
      return;
    }
    if (preset.custom && !baseUrl.trim()) {
      setError("请填写 Base URL。");
      return;
    }
    // Only the server can look up a previously saved key for a manually entered URL.
    if (!preset.custom && !keyAvailable) {
      setError("请填写 API Key。");
      return;
    }
    const context = parseNumber(contextWindow);
    const output = parseNumber(maxTokens);
    if (Number.isNaN(context)) {
      setError("上下文窗口必须是正整数。");
      return;
    }
    if (Number.isNaN(output)) {
      setError("最大输出 tokens 必须是正整数。");
      return;
    }
    if (context && output && output > context) {
      setError(`模型 ${chosenModel} 的最大输出 tokens 不能大于上下文窗口。`);
      return;
    }

    const modelApi = preset.custom ? undefined : selectedModel?.api ?? preset.defaultApi;
    const runtimeLabel = sameEndpoint && currentProvider === preset.provider && view?.runtime?.modelId === chosenModel
      ? view.runtime.modelLabel : undefined;
    const chosenLabel = selectedModel?.name ?? runtimeLabel ?? chosenModel;
    const modelEntries = selectedIds
      .map((id) => models.find((model) => model.id === id))
      .filter((model): model is ModelOption => Boolean(model))
      .map((model) => {
        const previous = sameEndpoint && view?.settings?.provider === preset.provider
          ? savedModelsOf(view.settings).find((entry) => entry.id === model.id) : undefined;
        // Only the active row has editable limits in this form.
        const limits = previous && model.id !== chosenModel ? consistentLimits({
          ...model,
          contextWindow: previous.contextWindow ?? model.contextWindow,
          maxTokens: previous.maxTokens ?? model.maxTokens,
        }) : consistentLimits(model);
        return {
          id: model.id,
          label: model.name,
          ...(!preset.custom ? { api: model.api ?? previous?.api ?? preset.defaultApi } : {}),
          ...(limits.contextWindow ? { contextWindow: limits.contextWindow } : {}),
          ...(limits.maxTokens ? { maxTokens: limits.maxTokens } : {}),
          ...(previous?.reasoning !== undefined ? { reasoning: previous.reasoning } : model.known ? { reasoning: model.reasoning } : {}),
          ...(previous?.thinkingLevel ? { thinkingLevel: previous.thinkingLevel } : {}),
          ...(previous?.vision !== undefined ? { vision: previous.vision } : {}),
        };
      });
    // The active model is always enabled; its own overrides win. When the user lowers
    // the context below the model's default output, that inherited value is clamped.
    const activeIndex = modelEntries.findIndex((entry) => entry.id === chosenModel);
    const activeContext = context ?? modelEntries[activeIndex]?.contextWindow;
    const inheritedMax = modelEntries[activeIndex]?.maxTokens;
    const activeMax =
      output ??
      (activeContext && inheritedMax && inheritedMax > activeContext
        ? activeContext
        : inheritedMax);
    const activeEntry = {
      id: chosenModel,
      label: chosenLabel,
      ...(modelApi ? { api: modelApi } : {}),
      ...(activeContext ? { contextWindow: activeContext } : {}),
      ...(activeMax ? { maxTokens: activeMax } : {}),
      ...(vision !== undefined ? { vision } : {}),
      ...(activeIndex === -1 && sameEndpoint && view?.settings?.provider === preset.provider && view.settings.model === chosenModel
        ? { reasoning: view.settings.reasoning, thinkingLevel: view.settings.thinkingLevel } : {}),
    };
    if (activeIndex === -1) modelEntries.push(activeEntry);
    else modelEntries[activeIndex] = { ...modelEntries[activeIndex], ...activeEntry };

    setSaving(true);
    setError(null);
    const editedBaseUrl = baseUrl.trim();
    const persistedBaseUrl = preset.custom
      ? editedBaseUrl
      : editedBaseUrl && editedBaseUrl !== preset.baseUrl
        ? editedBaseUrl
        : undefined;
    try {
      const next = await api.saveSettings({
        provider: preset.provider,
        api: preset.custom ? apiProtocol : undefined,
        baseUrl: persistedBaseUrl,
        model: chosenModel,
        modelLabel: chosenLabel,
        modelApi,
        contextWindow: context,
        maxTokens: output,
        models: modelEntries,
        allowNoKey: preset.custom ? allowNoKey : undefined,
        apiKey: apiKey.trim() || undefined,
        ...(vision !== undefined ? { vision } : {}),
      });
      setView(next);
      setApiKey("");
      onSaved(next);
      onClose();
    } catch (value) {
      setError((value as Error).message || "保存模型设置失败");
    } finally {
      setSaving(false);
    }
  };

  const effectiveContext =
    parseNumber(contextWindow) || selectedModel?.contextWindow || view?.runtime?.contextWindow;
  const effectiveMax =
    parseNumber(maxTokens) || selectedModel?.maxTokens || view?.runtime?.maxTokens;
  const catalogVision = selectedModel?.vision ?? (view?.runtime?.modelId === modelId ? view.runtime.vision : false);
  const effectiveVision = vision ?? catalogVision;

  return (
    <div
      className="dialog-overlay settings-overlay"
      role="presentation"
      onMouseDown={onClose}
    >
      <div
        className="settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="模型设置"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="settings-head">
          <div>
            <h2>模型设置</h2>
            <p>
              {tab === "model"
                ? "填入 API Key 后获取模型列表，勾选一个或多个模型；聊天框底部可随时切换当前模型。"
                : "为语音输入和实时语音对话配置识别、合成模型。"}
            </p>
          </div>
          <div className="settings-tabs" role="tablist" aria-label="设置分类">
            <button type="button" role="tab" aria-selected={tab === "model"} className={tab === "model" ? "is-active" : ""} onClick={() => setTab("model")}>
              对话模型
            </button>
            <button type="button" role="tab" aria-selected={tab === "voice"} className={tab === "voice" ? "is-active" : ""} onClick={() => setTab("voice")}>
              语音
            </button>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <X size={17} />
          </button>
        </header>

        {tab === "voice" ? (
          <VoiceSettings onChanged={onVoiceChanged} onClose={onClose} />
        ) : (
        <>
        <div className="settings-body">
          <aside className="settings-providers">
            <label className="settings-search">
              <Search size={14} />
              <input
                value={providerQuery}
                onChange={(event) => setProviderQuery(event.target.value)}
                placeholder="搜索厂商"
                spellCheck={false}
              />
            </label>
            <div className="settings-provider-scroll">
              {grouped.map(({ group, items }) => (
                <section key={group} className="settings-group">
                  <div className="settings-group-label">{group}</div>
                  {items.map((item) => {
                    const inactive = unavailable(item);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`settings-provider ${item.id === presetId ? "is-active" : ""} ${
                          inactive ? "is-inactive" : ""
                        }`}
                        onClick={() => applyPreset(item, true)}
                        title={item.hint}
                      >
                        <span className="settings-provider-name">{item.name}</span>
                        <span className="settings-provider-meta">
                          {item.custom
                            ? "自定义"
                            : inactive
                              ? item.oauthOnly
                                ? "登录"
                                : "需配置"
                              : PROTOCOL_LABELS[item.protocol] ??
                                item.protocol.replace(/-/g, " ")}
                        </span>
                      </button>
                    );
                  })}
                </section>
              ))}
              {grouped.length === 0 && <div className="settings-empty">没有匹配的厂商</div>}
            </div>
          </aside>

          <section className="settings-form">
            {loading && !view ? (
              <div className="settings-loading">
                <LoaderCircle size={16} className="spin" />
                正在读取设置…
              </div>
            ) : (
              <>
                {view?.error && <div className="settings-error">{view.error}</div>}
                {!preset && error && <div className="settings-error">{error}</div>}
                <div className="settings-current">
                  <div>
                    <div className="settings-current-label">当前使用</div>
                    <div className="settings-current-value">
                      {view?.runtime ? `${view.runtime.provider} · ${view.runtime.modelLabel}` : "未配置模型"}
                    </div>
                  </div>
                  {view?.runtime && (
                    <span className="settings-badge">
                      {view.runtime.contextWindow.toLocaleString()} ctx
                    </span>
                  )}
                </div>

                {preset && disabled && (
                  <div className="settings-section">
                    <div className="settings-section-title">{preset.name}</div>
                    <div className="settings-warning">
                      {preset.hint ?? "该厂商需要在 .env 中配置，暂不支持在界面保存。"}
                    </div>
                  </div>
                )}

                {preset && !disabled && (
                  <div className="settings-section">
                    <div className="settings-section-title">
                      {preset.name}
                      {preset.keyUrl && (
                        <a
                          className="settings-key-link"
                          href={preset.keyUrl}
                          target="_blank"
                          rel="noreferrer"
                        >
                          获取 Key <ExternalLink size={11} />
                        </a>
                      )}
                    </div>

                    {useLogin ? (
                      <div className="settings-hint">已识别 Pi 登录凭据，使用账号可用的模型目录。</div>
                    ) : preset.hint && <div className="settings-hint">{preset.hint}</div>}

                    {!useLogin && <label className="settings-field">
                      <span className="settings-label">
                        <KeyRound size={13} />
                        API Key
                      </span>
                      <span className="settings-input-row">
                        <input
                          type={showKey ? "text" : "password"}
                          value={apiKey}
                          onChange={(event) => { setApiKey(event.target.value); if (event.target.value) setAllowNoKey(false); }}
                          placeholder={
                            hasStoredKey
                              ? currentKeyHint
                                ? `已保存 ${currentKeyHint}，留空继续使用`
                                : "已保存 Key，留空继续使用"
                              : hasAmbientKey
                                ? "已从环境变量读取，留空继续使用"
                                : "粘贴 API Key"
                          }
                          autoComplete="off"
                          spellCheck={false}
                        />
                        <button
                          type="button"
                          className="settings-input-action"
                          onClick={() => setShowKey((value) => !value)}
                          aria-label={showKey ? "隐藏 Key" : "显示 Key"}
                        >
                          {showKey ? <EyeOff size={15} /> : <Eye size={15} />}
                        </button>
                      </span>
                    </label>}

                    {preset.custom ? (
                      <>
                        <label className="settings-field">
                          <span className="settings-label">Base URL</span>
                          <input
                            value={baseUrl}
                            onChange={(event) => setBaseUrl(event.target.value)}
                            placeholder="https://your-gateway.example/v1"
                            spellCheck={false}
                          />
                        </label>
                        <label className="settings-field">
                          <span className="settings-label">协议</span>
                          <select
                            value={apiProtocol}
                            onChange={(event) =>
                              setApiProtocol(event.target.value as SettingsCustomApi)
                            }
                          >
                            {CUSTOM_APIS.map((value) => (
                              <option key={value} value={value}>
                                {API_LABELS[value]}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="settings-check">
                          <input
                            type="checkbox"
                            checked={allowNoKey}
                            onChange={(event) => { setAllowNoKey(event.target.checked); if (event.target.checked) setApiKey(""); }}
                          />
                          这是无需 Key 的本地服务
                        </label>
                      </>
                    ) : (
                      !useLogin && <div className="settings-advanced">
                        <button
                          type="button"
                          className="settings-advanced-toggle"
                          onClick={() => setAdvanced((value) => !value)}
                        >
                          <ChevronDown
                            size={14}
                            className={advanced ? "is-open" : ""}
                          />
                          高级：自定义端点
                        </button>
                        {advanced && (
                          <label className="settings-field">
                            <span className="settings-label">Base URL（可选）</span>
                            <input
                              value={baseUrl}
                              onChange={(event) => setBaseUrl(event.target.value)}
                              placeholder={preset.baseUrl ?? "使用厂商默认地址"}
                              spellCheck={false}
                            />
                          </label>
                        )}
                      </div>
                    )}

                    <div className="settings-fetch">
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => void fetchModels()}
                        disabled={listing || disabled}
                      >
                        {listing ? (
                          <LoaderCircle size={14} className="spin" />
                        ) : (
                          <RefreshCw size={14} />
                        )}
                        {listing ? "获取中…" : useLogin ? "刷新模型目录" : "获取模型列表"}
                      </button>
                      <span className="settings-fetch-hint">
                        {disabled
                          ? "该厂商需在 .env 中配置"
                          : `当前接口：${PROTOCOL_LABELS[preset.protocol] ?? preset.protocol}`}
                      </span>
                    </div>

                    {notice && <div className="settings-hint">{notice}</div>}
                    {warning && <div className="settings-warning">{warning}</div>}
                    {error && <div className="settings-error">{error}</div>}

                    <div className="settings-models">
                      <div className="settings-models-head">
                        <span className="settings-label">
                          模型
                          {selectedIds.length > 0 && (
                            <span className="settings-count">已选 {selectedIds.length}</span>
                          )}
                        </span>
                        <span className="settings-models-tools">
                          <button
                            type="button"
                            className="settings-mini"
                            onClick={selectAllModels}
                            disabled={models.length === 0 || listing}
                          >
                            全选
                          </button>
                          <button
                            type="button"
                            className="settings-mini"
                            onClick={clearModels}
                            disabled={selectedIds.length === 0}
                          >
                            清空
                          </button>
                          <span className="settings-count">
                            {models.length > 0
                              ? `${models.length} 个`
                              : modelId
                                ? "手动填写"
                                : "尚未获取"}
                          </span>
                        </span>
                      </div>
                      {models.length > 0 && (
                        <label className="settings-search settings-model-search">
                          <Search size={13} />
                          <input
                            value={modelQuery}
                            onChange={(event) => setModelQuery(event.target.value)}
                            placeholder="筛选模型"
                            spellCheck={false}
                          />
                        </label>
                      )}
                      <div className="settings-model-list">
                        {filteredModels.map((model) => {
                          const selected = selectedIds.includes(model.id);
                          const active = model.id === modelId;
                          const details = [
                            model.name !== model.id ? model.id : null,
                            model.contextWindow
                              ? `${model.contextWindow.toLocaleString()} ctx`
                              : null,
                            model.maxTokens
                              ? `${model.maxTokens.toLocaleString()} out`
                              : null,
                            model.reasoning ? "推理" : null,
                            model.saved ? "已保存" : !model.known ? "目录外" : null,
                          ]
                            .filter(Boolean)
                            .join(" · ");
                          return (
                            <div
                              key={`${model.id}-${model.source}`}
                              className={`settings-model ${selected ? "is-selected" : ""} ${
                                active ? "is-active" : ""
                              }`}
                              title="点击设为当前模型"
                              onClick={() => setActiveModel(model)}
                            >
                              <button
                                type="button"
                                role="checkbox"
                                aria-checked={selected}
                                className="settings-model-check"
                                title={selected ? "取消启用" : "启用"}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  toggleModel(model);
                                }}
                              >
                                {selected ? <Check size={12} /> : null}
                              </button>
                              <button
                                type="button"
                                className="settings-model-main"
                                title="设为当前模型"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setActiveModel(model);
                                }}
                              >
                                <span className="settings-model-id" title={model.name}>{model.name}</span>
                                <span className="settings-model-sub">
                                  {details || "使用模型默认限制"}
                                </span>
                              </button>
                              {active && <span className="settings-model-badge">当前</span>}
                            </div>
                          );
                        })}
                        {filteredModels.length === 0 && models.length > 0 && (
                          <div className="settings-empty">没有匹配的模型</div>
                        )}
                        {models.length === 0 && (
                          <div className="settings-empty">
                            填入 Key 后点击「获取模型列表」，勾选要启用的模型；也可以直接手动填写模型 ID。
                          </div>
                        )}
                      </div>
                      {models.length > 0 && (
                        <div className="settings-model-hint">
                          勾选左侧方框启用模型；点击模型行设为当前模型。
                        </div>
                      )}
                      <label className="settings-field settings-manual">
                        <span className="settings-label">当前模型 ID</span>
                        <input
                          value={modelId}
                          onChange={(event) => setModelId(event.target.value)}
                          placeholder="例如 deepseek-chat"
                          spellCheck={false}
                        />
                      </label>
                    </div>

                    <div className="settings-limits">
                      <div className="settings-hint settings-limits-note">
                        以下限制只作用于当前模型「{selectedModel?.name || modelId || "手动填写"}」。
                      </div>
                      <label className="settings-field">
                        <span className="settings-label">上下文窗口</span>
                        <input
                          type="number"
                          min={1}
                          value={contextWindow}
                          onChange={(event) => changeContext(event.target.value)}
                          placeholder={`模型默认 ${effectiveContext?.toLocaleString() ?? ""}`}
                        />
                        <span className="settings-chips">
                          {CONTEXT_PRESETS.map((item) => (
                            <button
                              key={item.label}
                              type="button"
                              className={contextWindow === String(item.value) ? "is-active" : ""}
                              onClick={() => changeContext(String(item.value))}
                            >
                              {item.label}
                            </button>
                          ))}
                          <button
                            type="button"
                            className={!contextWindow ? "is-active" : ""}
                            onClick={() => changeContext("")}
                          >
                            默认
                          </button>
                        </span>
                      </label>
                      <label className="settings-field">
                        <span className="settings-label">最大输出 tokens</span>
                        <input
                          type="number"
                          min={1}
                          value={maxTokens}
                          onChange={(event) => setMaxTokens(event.target.value)}
                          placeholder={`模型默认 ${effectiveMax?.toLocaleString() ?? ""}`}
                        />
                      </label>
                      <label className="settings-check settings-vision">
                        <input
                          type="checkbox"
                          checked={effectiveVision}
                          onChange={(event) => setVision(event.target.checked)}
                        />
                        <span>
                          支持图片输入（视觉）
                          <small>
                            {vision === undefined
                              ? catalogVision ? "模型目录标记为支持视觉。" : "目录外或自定义模型默认关闭；确认模型能看图后再开启。"
                              : "已手动设置。"}
                          </small>
                        </span>
                      </label>
                    </div>
                  </div>
                )}
              </>
            )}
          </section>
        </div>

        <footer className="settings-foot">
          <div className="settings-foot-info">
            {error && (
              <div className="settings-foot-error" role="alert" title={error}>
                {error}
              </div>
            )}
          </div>
          <div className="settings-actions">
            <button type="button" className="btn-secondary" onClick={onClose} disabled={saving}>
              取消
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={() => void save()}
              disabled={saving || loading || listing || disabled || !preset}
            >
              {saving ? "保存中…" : "保存并使用"}
            </button>
          </div>
        </footer>
        </>
        )}
      </div>
    </div>
  );
}
