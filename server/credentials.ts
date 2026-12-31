import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import lockfile from "proper-lockfile";
import type { AuthOperationOptions, Credential, CredentialStore } from "@earendil-works/pi-ai";

type Credentials = Record<string, Credential>;

export function credentialFile(env: Record<string, string | undefined> = process.env): string {
  const configured = env.CHAT_AUTH_FILE?.trim() || path.join(process.cwd(), ".data", "auth.json");
  return path.resolve(configured.startsWith("~/") ? path.join(os.homedir(), configured.slice(2)) : configured);
}

function isCredential(value: unknown): value is Credential {
  if (!value || typeof value !== "object") return false;
  const credential = value as Record<string, unknown>;
  if (credential.type === "oauth") {
    return typeof credential.access === "string" && typeof credential.refresh === "string"
      && typeof credential.expires === "number" && Number.isFinite(credential.expires);
  }
  if (credential.type !== "api_key" || (credential.key !== undefined && typeof credential.key !== "string")) return false;
  return credential.env === undefined || (credential.env !== null && typeof credential.env === "object"
    && !Array.isArray(credential.env) && Object.values(credential.env).every((entry) => typeof entry === "string"));
}

/** pi-compatible auth.json with atomic private writes and cross-process refresh locking. */
export class FileCredentialStore implements CredentialStore {
  constructor(readonly file: string) {}

  private async readAll(options?: AuthOperationOptions): Promise<Credentials> {
    options?.signal?.throwIfAborted();
    let raw: string;
    try { raw = await fs.readFile(this.file, { encoding: "utf8", signal: options?.signal }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return Object.create(null) as Credentials;
      throw error;
    }
    let data: unknown;
    // Parse failures must not echo JSON fragments containing tokens.
    try { data = JSON.parse(raw); } catch { throw new Error("Invalid auth.json: expected a credential object."); }
    if (!data || typeof data !== "object" || Array.isArray(data) || !Object.values(data).every(isCredential)) {
      throw new Error("Invalid auth.json: unsupported credential format.");
    }
    return Object.assign(Object.create(null), data) as Credentials;
  }

  private async writeAll(data: Credentials): Promise<void> {
    const temporary = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      await fs.rename(temporary, this.file);
    } finally { await fs.rm(temporary, { force: true }); }
  }

  private async locked<T>(fn: () => Promise<T>, options?: AuthOperationOptions): Promise<T> {
    options?.signal?.throwIfAborted();
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    let release: (() => Promise<void>) | undefined;
    while (!release) {
      options?.signal?.throwIfAborted();
      try {
        release = await lockfile.lock(this.file, { realpath: false, retries: 0, stale: 120_000, update: 30_000 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error;
        await delay(100, undefined, { signal: options?.signal });
      }
    }
    try { options?.signal?.throwIfAborted(); return await fn(); }
    finally { await release(); }
  }

  async read(providerId: string, options?: AuthOperationOptions) {
    return (await this.readAll(options))[providerId];
  }

  async list(options?: AuthOperationOptions) {
    return Object.entries(await this.readAll(options)).map(([providerId, credential]) => ({ providerId, type: credential.type }));
  }

  async modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: AuthOperationOptions) {
    return this.locked(async () => {
      const data = await this.readAll(options);
      const credential = await fn(data[providerId]);
      options?.signal?.throwIfAborted();
      if (credential !== undefined) {
        if (!isCredential(credential)) throw new Error("Cannot persist an invalid credential.");
        data[providerId] = credential;
        await this.writeAll(data);
      }
      return data[providerId];
    }, options);
  }

  async delete(providerId: string, options?: AuthOperationOptions) {
    await this.locked(async () => {
      const data = await this.readAll(options);
      delete data[providerId];
      options?.signal?.throwIfAborted();
      await this.writeAll(data);
    }, options);
  }
}
