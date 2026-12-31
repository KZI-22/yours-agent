import fs from "node:fs/promises";
import path from "node:path";
import { DATA_DIR } from "../env.js";
import { backgroundStore } from "./store.js";

// The default scopes travel with .data/. A custom external root must not
// inherit progress from an unrelated history when configuration changes.
export function contentScope(root: string) {
  const relative = path.relative(DATA_DIR, root);
  return relative === ".." || relative.startsWith(`..${path.sep}`) ? path.resolve(root) : relative || ".";
}

/** One independently validated checkpoint per worker/content root. A broken
 * import blocks only this worker; the original file remains repairable. */
export class WorkerLedger<T extends object> {
  constructor(
    private readonly name: "feed" | "dreaming" | "consolidation",
    private readonly legacy: string,
    private readonly empty: () => T,
    private readonly parse: (raw: string) => T,
    private readonly store = backgroundStore,
  ) {}

  private decode(raw: string) {
    try { return this.parse(raw); }
    catch { throw new Error(`Invalid ${this.name} ledger.`); }
  }

  async read(root: string): Promise<T> {
    const key = contentScope(root);
    const current = this.store.workerLedger(this.name, key);
    if (current !== undefined) return this.decode(current);
    let raw: string | undefined;
    try { raw = await fs.readFile(path.join(root, this.legacy), "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const initial = raw === undefined ? this.empty() : this.decode(raw);
    return this.store.transaction(() => {
      // A manual run may have committed newer progress during file I/O.
      const saved = this.store.workerLedger(this.name, key);
      if (saved !== undefined) return this.decode(saved);
      this.store.saveWorkerLedger(this.name, key, initial);
      return initial;
    });
  }

  write(root: string, value: T) {
    this.store.saveWorkerLedger(this.name, contentScope(root), value);
  }
}
