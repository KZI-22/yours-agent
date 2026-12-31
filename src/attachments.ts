import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "./api";
import type { AttachmentKind, AttachmentRef } from "./types";

export const MAX_ATTACHMENTS = 10;
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_EDGE = 2048;
const IMAGE_TARGET_BYTES = 3.5 * 1024 * 1024;
const MODEL_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

export interface DraftAttachment {
  localId: string;
  name: string;
  size: number;
  kind: AttachmentKind;
  /** Object URL for image thumbnails before (and after) the upload. */
  previewUrl?: string;
  status: "uploading" | "ready" | "error";
  progress: number;
  error?: string;
  ref?: AttachmentRef;
  file: File;
}

function makeId() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function guessKind(file: File): AttachmentKind {
  if (file.type.startsWith("image/")) return "image";
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) return "pdf";
  return "file";
}

/**
 * Downscale large photos before upload: vision models resize to about 2K
 * anyway, and providers cap image payloads at a few megabytes. Formats a model
 * cannot read (HEIC, BMP, ...) are converted when the browser can decode them.
 */
async function prepareImage(file: File): Promise<{ blob: Blob; name: string }> {
  if (file.type === "image/gif" || typeof createImageBitmap !== "function") return { blob: file, name: file.name };
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return { blob: file, name: file.name };
  }
  const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && MODEL_IMAGE_TYPES.includes(file.type) && file.size <= IMAGE_TARGET_BYTES) {
    bitmap.close();
    return { blob: file, name: file.name };
  }
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d");
  if (!context) {
    bitmap.close();
    return { blob: file, name: file.name };
  }
  // JPEG has no alpha; flatten transparent PNGs onto white instead of black.
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.86));
  if (!blob) return { blob: file, name: file.name };
  const base = file.name.replace(/\.[^.]+$/, "") || "image";
  return { blob, name: `${base}.jpg` };
}

/** Clipboard images arrive as "image.png"; give them a readable, unique name. */
export function namePastedFile(file: File): File {
  if (file.name && file.name !== "image.png") return file;
  const stamp = new Date().toLocaleString("sv-SE").replace(/[: ]/g, "-");
  const extension = file.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
  return new File([file], `粘贴的图片-${stamp}.${extension}`, { type: file.type });
}

export function useDraftAttachments(notify: (message: string) => void) {
  const [items, setItems] = useState<DraftAttachment[]>([]);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const controllers = useRef(new Map<string, AbortController>());

  const patch = useCallback((localId: string, update: Partial<DraftAttachment>) => {
    setItems((previous) => previous.map((item) => (item.localId === localId ? { ...item, ...update } : item)));
  }, []);

  const upload = useCallback(async (item: DraftAttachment) => {
    const controller = new AbortController();
    controllers.current.set(item.localId, controller);
    try {
      const prepared = item.kind === "image" ? await prepareImage(item.file) : { blob: item.file, name: item.file.name };
      if (controller.signal.aborted) return;
      if (prepared.blob.size > MAX_UPLOAD_BYTES) throw new Error("文件超过 25 MB");
      const ref = await api.uploadFile(prepared.blob, prepared.name, {
        signal: controller.signal,
        onProgress: (fraction) => patch(item.localId, { progress: fraction }),
      });
      if (controller.signal.aborted) {
        void api.discardUpload(ref.id);
        return;
      }
      patch(item.localId, { status: "ready", progress: 1, ref, kind: ref.kind, name: ref.name, size: ref.size });
    } catch (error) {
      if ((error as Error).name === "AbortError") return;
      patch(item.localId, { status: "error", error: (error as Error).message || "上传失败" });
    } finally {
      controllers.current.delete(item.localId);
    }
  }, [patch]);

  const add = useCallback((files: File[]) => {
    if (files.length === 0) return;
    const room = MAX_ATTACHMENTS - itemsRef.current.length;
    if (room <= 0) {
      notify(`一条消息最多 ${MAX_ATTACHMENTS} 个附件`);
      return;
    }
    if (files.length > room) notify(`一条消息最多 ${MAX_ATTACHMENTS} 个附件，多出的 ${files.length - room} 个没有添加`);
    const next: DraftAttachment[] = files.slice(0, room).map((file) => {
      const kind = guessKind(file);
      const tooLarge = file.size > MAX_UPLOAD_BYTES;
      return {
        localId: makeId(),
        name: file.name || "file",
        size: file.size,
        kind,
        previewUrl: kind === "image" ? URL.createObjectURL(file) : undefined,
        status: tooLarge ? "error" : "uploading",
        progress: 0,
        error: tooLarge ? "文件超过 25 MB" : undefined,
        file,
      };
    });
    setItems((previous) => [...previous, ...next]);
    for (const item of next) if (item.status === "uploading") void upload(item);
  }, [notify, upload]);

  const retry = useCallback((localId: string) => {
    const item = itemsRef.current.find((entry) => entry.localId === localId);
    if (!item || item.status !== "error" || item.file.size > MAX_UPLOAD_BYTES) return;
    const reset = { ...item, status: "uploading" as const, progress: 0, error: undefined };
    patch(localId, reset);
    void upload(reset);
  }, [patch, upload]);

  const release = useCallback((item: DraftAttachment, discard: boolean) => {
    controllers.current.get(item.localId)?.abort();
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    if (discard && item.ref) void api.discardUpload(item.ref.id).catch(() => undefined);
  }, []);

  const remove = useCallback((localId: string) => {
    const item = itemsRef.current.find((entry) => entry.localId === localId);
    if (item) release(item, true);
    setItems((previous) => previous.filter((entry) => entry.localId !== localId));
  }, [release]);

  /** Drop everything; uploads that were never sent are discarded on the server. */
  const clear = useCallback(() => {
    for (const item of itemsRef.current) release(item, true);
    setItems([]);
  }, [release]);

  /** Hand the uploaded refs to a message and empty the tray without discarding them. */
  const take = useCallback((): AttachmentRef[] => {
    const refs = itemsRef.current.flatMap((item) => (item.ref ? [item.ref] : []));
    for (const item of itemsRef.current) release(item, false);
    setItems([]);
    return refs;
  }, [release]);

  useEffect(() => () => {
    for (const controller of controllers.current.values()) controller.abort();
  }, []);

  const uploading = items.some((item) => item.status === "uploading");
  const failed = items.some((item) => item.status === "error");
  const ready = items.filter((item) => item.status === "ready").length;
  const hasImages = items.some((item) => item.kind === "image" && item.status !== "error");

  return { items, add, remove, retry, clear, take, uploading, failed, ready, hasImages };
}

export type DraftAttachments = ReturnType<typeof useDraftAttachments>;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function fileExtension(name: string): string {
  const index = name.lastIndexOf(".");
  return index > 0 ? name.slice(index + 1).slice(0, 4).toUpperCase() : "FILE";
}
