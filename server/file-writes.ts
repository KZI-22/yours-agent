/**
 * Small shared helpers for durable, locally persisted text files.
 *
 * `atomicWriteFile` writes to a sibling temp file and renames it into place, so
 * a crash never leaves a half-written note. `enqueueFileTask` serialises tasks
 * per key (usually the memory root) so two writers cannot clobber each other.
 */

import fs from "node:fs";
import path from "node:path";

export async function atomicWriteFile(file: string, content: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o755 });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await fs.promises.writeFile(tmp, content, "utf8");
  await fs.promises.rename(tmp, file);
}

const queues = new Map<string, Promise<unknown>>();

/** Run tasks for one key one after another; a rejected task does not block the queue. */
export function enqueueFileTask<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  queues.set(
    key,
    next.catch(() => undefined),
  );
  return next;
}
