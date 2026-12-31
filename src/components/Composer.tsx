import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  AudioLines,
  Check,
  ChevronDown,
  ImageOff,
  Mic,
  Paperclip,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { namePastedFile, type DraftAttachments } from "../attachments";
import { unlockAudio } from "../voice/audio";
import type { ChatQuote, RuntimeInfo, StoredModel, ThinkingLevel, VoiceCapabilities } from "../types";
import { DraftAttachmentTray } from "./Attachments";
import { VoiceRecorder } from "./VoiceRecorder";
import { AccessPicker, ApprovalBar, type Access } from "./ToolAccess";

const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: "关闭", minimal: "极低", low: "Low", medium: "中", high: "High", xhigh: "极高", max: "Max",
};

export function Composer({
  access,
  value,
  onChange,
  onSend,
  onStop,
  streaming,
  disabled,
  config,
  models,
  focusSignal,
  onSelectModel,
  modelBusy,
  onThinkingChange,
  quote,
  onClearQuote,
  attachments,
  voice,
  onOpenVoiceSettings,
  onStartVoiceMode,
  onNotify,
}: {
  access: Access;
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  streaming: boolean;
  disabled?: boolean;
  config: RuntimeInfo | null;
  models: StoredModel[];
  focusSignal: number;
  onSelectModel: (modelId: string) => void;
  modelBusy: boolean;
  onThinkingChange: (level: ThinkingLevel) => void;
  quote: ChatQuote | null;
  onClearQuote: () => void;
  attachments: DraftAttachments;
  /** Voice models configured in settings; absent capabilities route to setup. */
  voice: VoiceCapabilities;
  onOpenVoiceSettings: () => void;
  onStartVoiceMode: () => void;
  onNotify: (message: string) => void;
}) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const switchRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [recording, setRecording] = useState(false);

  const visionBlocked = attachments.hasImages && config?.vision === false;
  const hasText = value.trim().length > 0;
  const showStop = streaming && !hasText && attachments.items.length === 0;
  const canSend = (hasText || attachments.ready > 0) && !attachments.uploading && !visionBlocked && !disabled;
  const sendBlockedReason = attachments.uploading
    ? "附件还在上传"
    : visionBlocked
      ? "当前模型不支持图片输入"
      : undefined;
  const conversationReady = voice.stt && voice.tts;

  const submit = () => {
    if (!canSend || recording) return;
    onSend();
  };

  const insertTranscript = useCallback((text: string) => {
    setRecording(false);
    const node = textarea.current;
    const current = node?.value ?? "";
    const start = node?.selectionStart ?? current.length;
    const end = node?.selectionEnd ?? current.length;
    const before = current.slice(0, start);
    const after = current.slice(end);
    const glue = before && !/\s$/.test(before) && /^[A-Za-z0-9]/.test(text) ? " " : "";
    onChange(`${before}${glue}${text}${after}`);
    requestAnimationFrame(() => {
      const caret = before.length + glue.length + text.length;
      textarea.current?.focus();
      textarea.current?.setSelectionRange(caret, caret);
    });
  }, [onChange]);
  const cancelRecording = useCallback(() => {
    setRecording(false);
    requestAnimationFrame(() => textarea.current?.focus());
  }, []);

  const startRecording = () => {
    if (!voice.stt) {
      onOpenVoiceSettings();
      return;
    }
    unlockAudio();
    setRecording(true);
  };

  const startConversation = () => {
    if (!conversationReady) {
      onOpenVoiceSettings();
      return;
    }
    unlockAudio();
    onStartVoiceMode();
  };

  useEffect(() => {
    const node = textarea.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(node.scrollHeight, 208)}px`;
  }, [value]);

  useEffect(() => {
    if (focusSignal > 0 && window.innerWidth > 900) textarea.current?.focus();
  }, [focusSignal]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!switchRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const choices = models.length ? models : config ? [{ id: config.modelId, label: config.modelLabel }] : [];
  const levels = (config?.thinkingLevels ?? ["off"]).filter((level) => level !== "off");
  const enabled = config?.thinkingLevel !== undefined && config.thinkingLevel !== "off";
  const [preferredLevel, setPreferredLevel] = useState<Exclude<ThinkingLevel, "off">>("high");
  const strength = enabled ? config!.thinkingLevel : levels.includes(preferredLevel) ? preferredLevel : levels[0];
  const canThink = Boolean(config?.canConfigureThinking && levels.length);
  const canDisable = config?.thinkingLevels?.includes("off") ?? true;
  const busy = modelBusy || !config;

  const activeId = config?.modelId;

  return (
    <div className="composer-wrap">
      <ApprovalBar {...access} />
      <div className={`composer ${streaming ? "composer-streaming" : ""}${quote ? " composer-quoted" : ""}${recording ? " composer-recording" : ""}`}>
        {quote && (
          <div className="composer-quote">
            <span className="composer-quote-label">{"taskId" in quote ? "讨论后台任务" : "messageId" in quote ? "继续聊" : "讨论动态"}</span>
            <span className="composer-quote-title" title={quote.title}>{quote.title}</span>
            <button type="button" className="composer-quote-clear" onClick={onClearQuote} aria-label="取消引用">
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        )}
        <DraftAttachmentTray
          items={attachments.items}
          onRemove={attachments.remove}
          onRetry={attachments.retry}
          visionBlocked={visionBlocked}
        />
        {visionBlocked && (
          <div className="composer-notice" role="alert">
            <ImageOff size={13} aria-hidden="true" />
            <span>
              {config?.modelLabel ?? "当前模型"} 不支持图片输入。换一个视觉模型，或在模型设置里为它开启「支持图片输入（视觉）」。
            </span>
          </div>
        )}
        {recording ? (
          <VoiceRecorder onText={insertTranscript} onCancel={cancelRecording} onError={onNotify} />
        ) : (
          <textarea
            ref={textarea}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              }
            }}
            onPaste={(event) => {
              const files = [...event.clipboardData.files];
              if (files.length === 0) return;
              event.preventDefault();
              attachments.add(files.map(namePastedFile));
            }}
            placeholder={quote ? ("taskId" in quote ? "和 Yours 讨论这个后台任务…" : "messageId" in quote ? "问问 Yours 这条通知…" : "说说你对这条动态的看法…") : attachments.items.length ? "补充说明（可选）…" : streaming ? "补充消息，不打断当前步骤…" : "给 Yours 发消息…"}
            rows={1}
            spellCheck={false}
            aria-label="消息输入框"
          />
        )}
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            attachments.add([...(event.target.files ?? [])]);
            event.target.value = "";
          }}
        />
        <div className="composer-bar">
          <div className="composer-left">
            <button
              type="button"
              className="composer-icon"
              title="添加图片或文件（也可以拖入或粘贴）"
              aria-label="添加图片或文件"
              onClick={() => fileInput.current?.click()}
            >
              <Paperclip size={17} />
            </button>
            <AccessPicker {...access} />
            <div className="model-switch" ref={switchRef}>
              <button
                type="button"
                className={`model-pill ${menuOpen ? "is-open" : ""}`}
                title="模型与思考设置"
                aria-label="模型与思考设置"
                aria-haspopup="dialog"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((open) => !open)}
              >
                <Sparkles size={13} />
                <span>{config?.modelLabel ?? "Yours"}</span>
                <ChevronDown size={12} />
              </button>
              {menuOpen && (
                <div className="model-menu" role="dialog" aria-label="模型与思考设置">
                  <div className="model-menu-head">选择模型</div>
                  <div role="group" aria-label="选择模型">
                    {choices.map((model) => {
                      const active = model.id === activeId;
                      return (
                        <button
                          key={model.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={`model-menu-item ${active ? "is-active" : ""}`}
                          disabled={busy}
                          onClick={() => {
                            if (!active) onSelectModel(model.id);
                          }}
                        >
                          <span className="model-menu-check">
                            {active ? <Check size={12} /> : null}
                          </span>
                          <span className="model-menu-main">
                            <span className="model-menu-name">{model.label || model.id}</span>
                            {model.label && model.label !== model.id && (
                              <span className="model-menu-id">{model.id}</span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="model-thinking-controls">
                    <div className="model-thinking-row">
                      <span>思考模式</span>
                      <button type="button" role="switch" aria-checked={enabled}
                        aria-label="思考模式" className={`thinking-toggle ${enabled ? "is-on" : ""}`}
                        disabled={busy || !canThink || (enabled && !canDisable)}
                        onClick={() => onThinkingChange(enabled ? "off" : strength ?? "high")}>
                        <span />
                      </button>
                    </div>
                    <label className="model-thinking-row">
                      <span>思考强度</span>
                      <select aria-label="思考强度" value={strength ?? ""}
                        disabled={busy || !canThink || !enabled || levels.length === 1}
                        onChange={(event) => {
                          const level = event.target.value as Exclude<ThinkingLevel, "off">;
                          setPreferredLevel(level);
                          onThinkingChange(level);
                        }}>
                        {!levels.length && <option value="">不支持</option>}
                        {levels.map((level) => <option key={level} value={level}>{levels.length === 1 ? "厂商默认" : THINKING_LABELS[level]}</option>)}
                      </select>
                    </label>
                    <p className="model-thinking-hint">{busy ? "正在保存…" : !canThink ? "当前模型不支持思考模式" : enabled && !canDisable ? "此模型不支持关闭思考" : levels.length === 1 ? "此模型仅提供思考开关 · 对下一次回复生效" : "对下一次回复生效 · 仅展示 API 返回的思考内容"}</p>
                  </div>
                </div>
              )}
            </div>
          </div>
          <div className="composer-right">
            <button
              type="button"
              className={`composer-icon${voice.stt ? "" : " is-unconfigured"}`}
              title={voice.stt ? "语音输入" : "语音输入：点此配置语音识别模型"}
              aria-label="语音输入"
              onClick={startRecording}
              disabled={recording}
            >
              <Mic size={17} />
            </button>
            <button
              type="button"
              className={`composer-icon composer-voice${conversationReady ? "" : " is-unconfigured"}`}
              title={conversationReady ? "实时语音对话" : "实时语音对话：点此配置语音识别和语音合成"}
              aria-label="实时语音对话"
              onClick={startConversation}
              disabled={recording || streaming}
            >
              <AudioLines size={17} />
            </button>
            {showStop ? (
              <button key="stop" type="button" className="send-btn stop" onClick={onStop} aria-label="停止生成" title="停止生成">
                <Square size={13} fill="currentColor" />
              </button>
            ) : (
              <button
                key="send"
                type="button"
                className="send-btn"
                onClick={submit}
                disabled={!canSend || recording}
                aria-label={streaming ? "发送补充消息" : "发送"}
                title={sendBlockedReason ?? (streaming ? "当前步骤结束后加入对话" : "发送")}
              >
                <ArrowUp size={17} strokeWidth={2.4} />
              </button>
            )}
          </div>
        </div>
      </div>
      <div className="composer-hint">
        <span>
          <kbd>Enter</kbd> {streaming ? "补充消息" : "发送"} · <kbd>Shift</kbd> + <kbd>Enter</kbd> 换行 · 可拖入或粘贴文件
        </span>
        <span>Yours 可能会犯错，请核对重要信息</span>
      </div>
    </div>
  );
}
