import { constants, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolPolicy } from "./tool-permissions.js";
import { obj, str } from "@earendil-works/pi-schema";
import {
  deleteAttachments, MAX_ATTACHMENTS, MAX_UPLOAD_BYTES, saveUpload, toAttachmentRef,
} from "./attachments.js";
import { WORKSPACE_DIR } from "./env.js";
import { resolveWorkspacePath } from "./local-tools.js";

const parameters = obj({
  path: str({ minLength: 1, description: "Path to a finished file inside the workspace, not a URL." }),
});

async function readFileSnapshot(file: string, signal?: AbortSignal) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Only regular workspace files without additional hard links can be sent.");
    if (stat.size > MAX_UPLOAD_BYTES) throw new Error("File exceeds the 25 MB attachment limit.");
    // Limit the read even if a producer is still appending to the file.
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new Error("File changed while reading. Wait for it to finish and try again.");
      offset += bytesRead;
    }
    return data;
  } finally {
    await handle.close();
  }
}

/** Only foreground chat gets this tool. The sent paths belong to one reply, not the session. */
export function createSendFileTool(sent: Set<string>, workspace = WORKSPACE_DIR): AgentTool<typeof parameters> & ToolPolicy {
  return {
    permission: "local",
    name: "send_file",
    label: "Send file",
    description: `Attach one finished workspace file to this chat reply. PNG, JPEG, WebP and GIF images appear inline; other files are downloadable. Up to ${MAX_ATTACHMENTS} files per reply, 25 MB each (20 MB for images). Send only the requested deliverables, never secrets or private application data.`,
    parameters,
    executionMode: "sequential",
    async execute(_id, { path: input }, signal) {
      signal?.throwIfAborted();
      const file = resolveWorkspacePath(input, workspace);
      const parts = path.relative(realpathSync(workspace), file).split(path.sep);
      if (parts.some(part => part.startsWith(".")) || /^(auth|credentials)\.json$/i.test(path.basename(file))) {
        throw new Error("Hidden files and credentials cannot be attached.");
      }
      if (sent.has(file)) throw new Error("Already attached to this reply. Do not send it again.");
      if (sent.size >= MAX_ATTACHMENTS) throw new Error("Attachment limit reached for this reply.");
      const data = await readFileSnapshot(file, signal);
      signal?.throwIfAborted();
      const meta = await saveUpload({ name: path.basename(file), data });
      if (signal?.aborted) {
        await deleteAttachments([meta.id]);
        signal.throwIfAborted();
      }
      sent.add(file);
      return {
        content: [{ type: "text", text: "Attached to this reply. The chat displays it automatically; do not repeat its path or embed a link." }],
        details: { attachment: toAttachmentRef(meta) },
      };
    },
  };
}
