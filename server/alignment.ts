/** Interaction guidance is independent of both pinned profiles and the chat memory tool. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MEMORY_DIR } from "./env.js";
import { atomicWriteFile, enqueueFileTask } from "./file-writes.js";
import { createLogger } from "./log.js";
import { containsSecret, stripComments } from "./memory.js";
import { containsSensitive } from "./sensitive.js";

const log = createLogger("dreaming");
export const ALIGNMENT_MAX_CHARS = 5_000;
const TEMPLATE = "# Alignment\n";

export function fingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function readAlignment(root = MEMORY_DIR) {
  const file = path.join(root, "alignment.md");
  if (!fs.existsSync(file)) {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(file, TEMPLATE, { flag: "wx", mode: 0o600 });
  }
  const content = fs.readFileSync(file, "utf8");
  return {
    kind: "alignment" as const,
    path: file,
    content,
    bytes: Buffer.byteLength(content),
    updatedAt: fs.statSync(file).mtimeMs,
    revision: fingerprint(content),
    maxChars: ALIGNMENT_MAX_CHARS,
  };
}

export function validateAlignment(content: string): void {
  if (content.length > ALIGNMENT_MAX_CHARS)
    throw new Error(`相处指南不能超过 ${ALIGNMENT_MAX_CHARS} 字符。`);
  if (containsSecret(content) || containsSensitive(content))
    throw new Error("相处指南不能包含凭据或个人标识。");
  if (/[\0<>]/.test(content))
    throw new Error("请使用纯文本或 Markdown，不要包含标签或尖括号。");
}

export function readAlignmentForPrompt(root = MEMORY_DIR): string {
  try {
    const text = stripComments(readAlignment(root).content);
    validateAlignment(text);
    return text === TEMPLATE.trim() ? "" : text;
  } catch {
    log.warn("Skipping invalid or unreadable alignment.md");
    return "";
  }
}

/** The editor and the dreamer both compare against the version they actually saw. */
export function writeAlignment(
  content: string,
  revision: string,
  root = MEMORY_DIR,
) {
  return enqueueFileTask(path.join(root, "alignment.md"), async () => {
    const previous = readAlignment(root);
    if (previous.revision !== revision)
      throw new Error("相处指南已更新，请先备份修改并重新加载。");
    const body = content.replace(/\r\n?/g, "\n");
    validateAlignment(body);
    // A no-change decision must preserve even a hand-edited file's line endings.
    if (content !== previous.content && body !== previous.content)
      await atomicWriteFile(previous.path, body);
    return readAlignment(root);
  });
}
