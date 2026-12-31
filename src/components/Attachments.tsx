import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Download, FileText, LoaderCircle, RotateCw, X } from "lucide-react";
import { fileExtension, formatBytes, type DraftAttachment } from "../attachments";
import { uploadUrl } from "../api";
import type { AttachmentKind, AttachmentRef } from "../types";

const KIND_LABELS: Record<AttachmentKind, string> = {
  image: "图片",
  pdf: "PDF",
  text: "文本",
  file: "文件",
};

function FileBadge({ name, kind }: { name: string; kind: AttachmentKind }) {
  return (
    <span className={`file-badge is-${kind}`} aria-hidden="true">
      {kind === "text" ? <FileText size={15} /> : <span>{kind === "pdf" ? "PDF" : fileExtension(name)}</span>}
    </span>
  );
}

/** Uploads waiting above the composer. */
export function DraftAttachmentTray({
  items,
  onRemove,
  onRetry,
  visionBlocked,
}: {
  items: DraftAttachment[];
  onRemove: (localId: string) => void;
  onRetry: (localId: string) => void;
  /** Images cannot be sent to the current model. */
  visionBlocked: boolean;
}) {
  if (items.length === 0) return null;
  return (
    <ul className="draft-attachments" aria-label="待发送的附件">
      {items.map((item) => {
        const failed = item.status === "error";
        const uploading = item.status === "uploading";
        const blocked = visionBlocked && item.kind === "image" && !failed;
        const status = failed
          ? item.error ?? "上传失败"
          : uploading
            ? item.progress > 0 ? `上传中 ${Math.round(item.progress * 100)}%` : "处理中…"
            : `${KIND_LABELS[item.kind]} · ${formatBytes(item.size)}`;
        if (item.kind === "image" && item.previewUrl) {
          return (
            <li
              key={item.localId}
              className={`draft-image${failed ? " is-error" : ""}${uploading ? " is-uploading" : ""}${blocked ? " is-blocked" : ""}`}
              title={`${item.name}\n${blocked ? "当前模型不支持图片" : status}`}
            >
              <img src={item.previewUrl} alt={item.name} />
              {uploading && (
                <span className="draft-image-overlay">
                  <LoaderCircle size={18} className="spin" aria-hidden="true" />
                </span>
              )}
              {failed && (
                <button type="button" className="draft-image-overlay" onClick={() => onRetry(item.localId)} aria-label={`重试上传 ${item.name}`}>
                  <RotateCw size={16} />
                </button>
              )}
              <button type="button" className="draft-remove" onClick={() => onRemove(item.localId)} aria-label={`移除 ${item.name}`}>
                <X size={11} strokeWidth={2.6} />
              </button>
            </li>
          );
        }
        return (
          <li key={item.localId} className={`draft-file${failed ? " is-error" : ""}`} title={item.name}>
            {uploading ? (
              <span className="file-badge is-loading" aria-hidden="true"><LoaderCircle size={15} className="spin" /></span>
            ) : (
              <FileBadge name={item.name} kind={item.kind} />
            )}
            <span className="draft-file-text">
              <span className="draft-file-name">{item.name}</span>
              {failed ? (
                <button type="button" className="draft-file-retry" onClick={() => onRetry(item.localId)}>
                  {status} · 重试
                </button>
              ) : (
                <span className="draft-file-meta">{status}</span>
              )}
            </span>
            {uploading && <span className="draft-file-progress" style={{ transform: `scaleX(${item.progress})` }} aria-hidden="true" />}
            <button type="button" className="draft-remove" onClick={() => onRemove(item.localId)} aria-label={`移除 ${item.name}`}>
              <X size={11} strokeWidth={2.6} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Attachments shown with a user or assistant message. */
export function MessageAttachments({ attachments }: { attachments: AttachmentRef[] }) {
  const [viewing, setViewing] = useState<AttachmentRef | null>(null);
  const images = attachments.filter((item) => item.kind === "image");
  const files = attachments.filter((item) => item.kind !== "image");
  return (
    <>
      {images.length > 0 && (
        <div className={`message-images count-${Math.min(images.length, 3)}`}>
          {images.map((image) => (
            <button key={image.id} type="button" className="message-image" onClick={() => setViewing(image)} aria-label={`查看图片 ${image.name}`}>
              <img src={uploadUrl(image.id)} alt={image.name} loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="message-files">
          {files.map((file) => (
            <a key={file.id} className="message-file" href={uploadUrl(file.id)} download={file.name} title={`下载 ${file.name}`}>
              <FileBadge name={file.name} kind={file.kind} />
              <span className="draft-file-text">
                <span className="draft-file-name">{file.name}</span>
                <span className="draft-file-meta">{KIND_LABELS[file.kind]} · {formatBytes(file.size)}</span>
              </span>
            </a>
          ))}
        </div>
      )}
      {viewing && createPortal(<ImageViewer image={viewing} onClose={() => setViewing(null)} />, document.body)}
    </>
  );
}

export function ImageViewer({ image, onClose }: { image: AttachmentRef; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="image-viewer" role="dialog" aria-modal="true" aria-label={image.name} onClick={onClose}>
      <img src={uploadUrl(image.id)} alt={image.name} onClick={(event) => event.stopPropagation()} />
      <div className="image-viewer-bar" onClick={(event) => event.stopPropagation()}>
        <span title={image.name}>{image.name} · {formatBytes(image.size)}</span>
        <a href={uploadUrl(image.id)} download={image.name} aria-label="下载图片"><Download size={15} /></a>
        <button type="button" onClick={onClose} aria-label="关闭"><X size={16} /></button>
      </div>
    </div>
  );
}
