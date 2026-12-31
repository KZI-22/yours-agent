// Feed chrome (§2.1, §2.8, §8.4): one compact board heading, posts first;
// surface background status only when it explains missing or stale content.
// Board management lives in the sidebar, outside the reading stream.
// A post is data, not HTML: the agent produces fields, this file renders them.
// Post hierarchy (§2.1, §3.6, §7.3.2): headline and summary first, uncropped
// cover and relevance second, provenance and interaction last. The full body,
// source list and topics are behind one reading disclosure. Use the existing
// 18/14/12px type and 4/8/12/16px spacing; accent is for links and active states.
import { useEffect, useId, useRef, useState } from "react";
import {
  Activity, ArrowUpRight, Check, ChevronDown, Heart, Inbox, MessagesSquare, PanelLeft,
  ThumbsDown, X,
} from "lucide-react";
import { suggestBoardDescription } from "../api";
import { DEFAULT_ACTIVITY_BOARD_ID, type ActivityBoard, type ActivityPost, type ActivitySource, type FeedStatus } from "../activity";
import { Markdown } from "./Markdown";

function postTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

function sourceName(source: ActivitySource): string {
  const fallback = source.title || "原文";
  try {
    return new URL(source.url).hostname.replace(/^www\./, "") || fallback;
  } catch {
    return fallback;
  }
}

export function ActivityView({
  board, posts, status, loading, loadError,
  onFeedback, onDiscuss, sidebarOpen, onOpenSidebar,
}: {
  board: ActivityBoard | null;
  posts: readonly ActivityPost[];
  status: FeedStatus | null;
  loading: boolean;
  loadError: boolean;
  onFeedback: (post: ActivityPost, kind: "like" | "dislike") => void;
  onDiscuss: (post: ActivityPost) => void;
  sidebarOpen: boolean;
  onOpenSidebar: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [board?.id, sidebarOpen]);

  const customBoard = Boolean(board && board.id !== DEFAULT_ACTIVITY_BOARD_ID);
  const warning = loadError ? "暂时无法读取最新动态。"
    : status?.enabled === false ? "自动更新已关闭。"
    : status?.lastError && !status.running ? "最近一次自动更新未完成。"
    : null;

  return (
    <main className="chat activity-view" aria-labelledby="activity-title" inert={sidebarOpen}>
      <header className="topbar">
        <div className="topbar-left">
          <button type="button" className="icon-btn topbar-menu" onClick={onOpenSidebar} aria-label="打开侧栏"
            aria-expanded={sidebarOpen} aria-controls="yours-sidebar">
            <PanelLeft size={18} aria-hidden="true" />
          </button>
          <span className="topbar-title">动态</span>
        </div>
      </header>
      <div className="chat-scroll">
        <div className="activity-column">
          <h1 className="activity-heading" id="activity-title" ref={heading} tabIndex={-1}>{board?.name ?? "动态"}</h1>
          {customBoard && <p className="activity-description">{board?.description}</p>}
          {board ? (
            <div className="activity-feed">
              {posts.length > 0 ? (
                <>
                  {warning && <p className="activity-notice" role="status">{warning} 以下是已有内容。</p>}
                  <ol className="activity-entries">
                    {posts.map((post) => (
                      <li key={post.id}>
                        <PostCard post={post} onFeedback={onFeedback} onDiscuss={onDiscuss} />
                      </li>
                    ))}
                  </ol>
                </>
              ) : loading ? (
                <p className="activity-muted" role="status">正在读取动态…</p>
              ) : (
                <div className="activity-empty" role="status">
                  <div className="activity-empty-icon"><Inbox size={20} aria-hidden="true" /></div>
                  <h2>还没有动态</h2>
                  <p>{warning ?? (status?.running
                    ? "正在后台更新，不用停在这里等。"
                    : "有新内容时，Yours 会自动发到这里。")}</p>
                </div>
              )}
            </div>
          ) : (
            <div className="activity-feed activity-empty">
              <div className="activity-empty-icon"><Inbox size={20} aria-hidden="true" /></div>
              <h2>还没有动态板块</h2>
              <p>可以在侧栏新建板块；新建后会立刻更新一次，之后按固定时段更新。</p>
            </div>
          )}
        </div>
      </div>
    </main>
  );
}

function PostCard({
  post, onFeedback, onDiscuss,
}: {
  post: ActivityPost;
  onFeedback: (post: ActivityPost, kind: "like" | "dislike") => void;
  onDiscuss: (post: ActivityPost) => void;
}) {
  const liked = Boolean(post.reaction?.liked);
  const disliked = Boolean(post.reaction?.disliked);
  const discussed = Boolean(post.reaction?.discussed);
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const cover = post.coverImage;
  const primarySource = post.sources[0];
  return (
    <article className="activity-post">
      <header>
        <h2>{post.title}</h2>
        {post.summary && <p className="activity-post-summary">{post.summary}</p>}
      </header>
      {cover && failedCover !== cover.url && (
        <a
          className="activity-post-cover"
          href={cover.sourceUrl}
          target="_blank"
          rel="noreferrer noopener"
          aria-label={cover.alt ? `${cover.alt}：查看配图来源` : `查看配图来源：${post.title}`}
        >
          <img
            src={cover.url}
            alt={cover.alt || ""}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setFailedCover(cover.url)}
          />
        </a>
      )}
      {post.why && (
        <p className="activity-post-why"><strong>与你相关</strong> {post.why}</p>
      )}
      <div className="activity-post-meta">
        {primarySource && (
          <a href={primarySource.url} target="_blank" rel="noreferrer noopener"
            title={primarySource.title || primarySource.url}>
            {sourceName(primarySource)}<ArrowUpRight size={12} aria-hidden="true" />
          </a>
        )}
        {post.sources.length > 1 && <span>{post.sources.length} 个来源</span>}
        <time dateTime={new Date(post.createdAt).toISOString()}>{postTime(post.createdAt)}</time>
      </div>
      <div className="activity-post-controls">
        <details className="activity-post-more">
          <summary>
            <span className="activity-details-closed">查看详情</span>
            <span className="activity-details-open">收起详情</span>
            <ChevronDown size={14} aria-hidden="true" />
          </summary>
          <div className="agent-content activity-post-body">
            <Markdown>{post.body}</Markdown>
          </div>
          {post.sources.length > 0 && (
            <div className="activity-sources">
              <strong>来源</strong>
              <ul>
                {post.sources.map((source) => (
                  <li key={source.url}>
                    <a href={source.url} target="_blank" rel="noreferrer noopener">
                      {source.title || source.url}<ArrowUpRight size={12} aria-hidden="true" />
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {post.topics.length > 0 && (
            <ul className="activity-topics" aria-label="主题">
              {post.topics.map((topic) => <li key={topic}>{topic}</li>)}
            </ul>
          )}
        </details>
        <footer className="activity-actions">
          <button type="button" className="activity-action"
            aria-pressed={liked} onClick={() => onFeedback(post, "like")}>
            {liked ? <Check size={14} aria-hidden="true" /> : <Heart size={14} aria-hidden="true" />}喜欢
          </button>
          <button type="button" className="activity-action"
            aria-pressed={disliked} onClick={() => onFeedback(post, "dislike")}>
            {disliked ? <Check size={14} aria-hidden="true" /> : <ThumbsDown size={14} aria-hidden="true" />}不感兴趣
          </button>
          <button type="button" className="activity-action" onClick={() => onDiscuss(post)}>
            <MessagesSquare size={14} aria-hidden="true" />{discussed ? "继续聊聊" : "和助手聊聊"}
          </button>
        </footer>
      </div>
    </article>
  );
}

// The editable text stays primary. A suggestion is a quiet, opt-in continuation
// below it, using the existing 12px meta text and 4/8px field spacing.
function completionSuffix(draft: string, suggestion: string): string {
  const needsSpace = /[a-z0-9,.;:!?)]$/i.test(draft) && /^[a-z0-9]/i.test(suggestion);
  return needsSpace ? ` ${suggestion}` : suggestion;
}

export function ActivityEditor({ board, onClose, onSave }: {
  board: ActivityBoard | null;
  onClose: () => void;
  onSave: (values: Pick<ActivityBoard, "name" | "description">) => Promise<boolean>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const hintId = useId();
  const [name, setName] = useState(board?.name ?? "");
  const [description, setDescription] = useState(board?.description ?? "");
  const descriptionField = useRef<HTMLTextAreaElement>(null);
  const [descriptionEdited, setDescriptionEdited] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [composing, setComposing] = useState(false);
  const [suggestion, setSuggestion] = useState("");
  const [generating, setGenerating] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => { node?.close(); };
  }, []);

  useEffect(() => {
    const topic = name.trim();
    const initial = !board && !descriptionEdited && !description;
    if (!topic || composing || saving || (!initial && (!completing || !description.trim() || description.length >= 500))) return;

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      if (initial) setGenerating(true);
      void suggestBoardDescription(topic, description, controller.signal).then(({ suggestion: text }) => {
        if (controller.signal.aborted || !text) return;
        if (initial) {
          setDescription((current) => current || text);
        } else {
          const suffix = completionSuffix(description, text);
          if (description.length + suffix.length <= 500) setSuggestion(suffix);
        }
      }).catch(() => {
        // Suggestions are optional: the editor remains usable without them.
      }).finally(() => {
        if (!controller.signal.aborted) setGenerating(false);
      });
    }, initial ? 650 : 800);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [board, completing, composing, description, descriptionEdited, name, saving]);

  const acceptSuggestion = () => {
    if (!suggestion) return;
    setDescription(description + suggestion);
    setDescriptionEdited(true);
    setSuggestion("");
    setCompleting(false);
    descriptionField.current?.focus();
  };

  return (
    <dialog
      ref={dialog}
      className="dialog activity-dialog"
      aria-labelledby={titleId}
      aria-describedby={hintId}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onClose();
      }}
    >
      <div className="dialog-head">
        <span className="dialog-icon"><Activity size={18} aria-hidden="true" /></span>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭"><X size={16} /></button>
      </div>
      <h2 id={titleId}>{board ? "编辑动态板块" : "新建动态板块"}</h2>
      <p id={hintId}>描述决定 Yours 每天在这个板块里找什么内容。</p>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!name.trim() || !description.trim() || saving) return;
        setSaving(true);
        void onSave({ name: name.trim(), description: description.trim() })
          .then((ok) => { if (!ok) setSaveFailed(true); })
          .finally(() => setSaving(false));
      }}>
        <label className="activity-field">
          <span>名称</span>
          <input autoFocus required maxLength={40} value={name} placeholder="例如：AI 研究动态"
            onCompositionStart={() => { setComposing(true); setGenerating(false); }}
            onCompositionEnd={() => setComposing(false)}
            onChange={(event) => {
              setName(event.target.value);
              if (!board && !descriptionEdited) setDescription("");
              setSuggestion("");
              setGenerating(false);
              setCompleting(false);
            }} />
        </label>
        <div className="activity-description-editor">
          <label className="activity-field">
            <span>描述</span>
            <textarea ref={descriptionField} required maxLength={500} rows={3} value={description}
              placeholder="例如：收录关于个人 Agent 和长期记忆的新论文及产品更新。"
              onCompositionStart={() => {
                setComposing(true);
                setDescriptionEdited(true);
                setSuggestion("");
                setGenerating(false);
              }}
              onCompositionEnd={() => setComposing(false)}
              onChange={(event) => {
                const field = event.target;
                setDescription(field.value);
                setDescriptionEdited(true);
                setGenerating(false);
                setSuggestion("");
                setCompleting(field.selectionStart === field.value.length && field.selectionEnd === field.value.length);
              }}
              onSelect={(event) => {
                const field = event.currentTarget;
                if (field.selectionStart !== field.value.length || field.selectionEnd !== field.value.length) {
                  setCompleting(false);
                  setSuggestion("");
                }
              }}
              onBlur={(event) => {
                if (event.relatedTarget?.closest(".activity-completion")) return;
                setCompleting(false);
                setSuggestion("");
              }}
              onKeyDown={(event) => {
                if (!suggestion || composing || event.nativeEvent.isComposing) return;
                if (event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey &&
                    event.currentTarget.selectionStart === description.length) {
                  event.preventDefault();
                  acceptSuggestion();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  setSuggestion("");
                  setCompleting(false);
                }
              }} />
          </label>
          {generating && <p className="activity-description-status" role="status">正在拟写描述…</p>}
          {suggestion && (
            <button type="button" className="activity-completion" onClick={acceptSuggestion}>
              <span><strong>建议续写：</strong>{suggestion}</span>
              <span className="activity-completion-hint">采纳 <kbd>Tab</kbd></span>
            </button>
          )}
        </div>
        {saveFailed && <p className="activity-error" role="alert">无法保存，请稍后重试。</p>}
        <div className="dialog-actions">
          <button type="button" className="btn-secondary" onClick={onClose}>取消</button>
          <button type="submit" className="btn-primary" disabled={!name.trim() || !description.trim() || saving}>
            {board ? "保存" : "创建板块"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
