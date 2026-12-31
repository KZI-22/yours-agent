import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { FileCredentialStore } from "./credentials.js";

async function temporaryStore(t: { after(fn: () => Promise<void>): void }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yours-auth-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return new FileCredentialStore(path.join(dir, "auth.json"));
}

test("credentials persist privately and list only non-secret metadata", async (t) => {
  const store = await temporaryStore(t);
  assert.equal(await store.read("openai"), undefined);
  await store.modify("openai", async () => ({ type: "api_key", key: "never-print-this-key" }));
  const next = new FileCredentialStore(store.file);
  assert.equal((await next.read("openai"))?.type, "api_key");
  assert.deepEqual(await next.list(), [{ providerId: "openai", type: "api_key" }]);
  if (process.platform !== "win32") assert.equal((await fs.stat(store.file)).mode & 0o777, 0o600);
  await next.modify("openai", async () => undefined);
  assert.deepEqual(await next.read("openai"), { type: "api_key", key: "never-print-this-key" });
  await next.delete("openai");
  assert.deepEqual(await next.list(), []);
  assert.deepEqual(await fs.readdir(path.dirname(store.file)), ["auth.json"]);
});

test("concurrent store instances serialize read/modify/write", async (t) => {
  const store = await temporaryStore(t);
  const other = new FileCredentialStore(store.file);
  await store.modify("counter", async () => ({ type: "api_key", key: "0" }));
  await Promise.all(Array.from({ length: 8 }, (_, index) => (index % 2 ? store : other).modify("counter", async (current) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { type: "api_key", key: String(Number(current?.type === "api_key" ? current.key : 0) + 1) };
  })));
  assert.deepEqual(await store.read("counter"), { type: "api_key", key: "8" });
});

test("lock serializes credential updates across processes", { timeout: 15000 }, async (t) => {
  const store = await temporaryStore(t);
  await store.modify("counter", async () => ({ type: "api_key", key: "0" }));
  const code = `
    import { FileCredentialStore } from './server/credentials.ts';
    const store = new FileCredentialStore(${JSON.stringify(store.file)});
    for (let i=0;i<3;i++) await store.modify('counter', async current => {
      await new Promise(resolve=>setTimeout(resolve,15));
      return {type:'api_key',key:String(Number(current.key)+1)};
    });
  `;
  const worker = () => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe"] });
    let error = "";
    child.stderr.on("data", (chunk) => { error += chunk; });
    child.on("error", reject);
    child.on("close", (exitCode) => exitCode === 0 ? resolve() : reject(new Error(error)));
  });
  await Promise.all([worker(), worker()]);
  assert.deepEqual(await store.read("counter"), { type: "api_key", key: "6" });
});

test("pi refreshes OAuth once under a persistent credential lock", async (t) => {
  const store = await temporaryStore(t);
  await store.modify("test-oauth", async () => ({ type: "oauth", access: "old", refresh: "old-refresh", expires: 0 }));
  let refreshCount = 0;
  const provider = createProvider({
    id: "test-oauth", models: [], api: openAICompletionsApi(),
    auth: { oauth: {
      name: "Test OAuth",
      login: async () => { throw new Error("unused"); },
      refresh: async () => {
        refreshCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { type: "oauth", access: "new", refresh: "rotated-refresh", expires: Date.now() + 3600000 };
      },
      toAuth: async (credential) => ({ apiKey: credential.access }),
    } },
  });
  const models = createModels({ credentials: store });
  models.setProvider(provider);
  const results = await Promise.all(Array.from({ length: 4 }, () => models.getAuth("test-oauth")));
  assert.equal(refreshCount, 1);
  assert.ok(results.every((result) => result?.auth.apiKey === "new"));
  const saved = await new FileCredentialStore(store.file).read("test-oauth");
  assert.equal(saved?.type === "oauth" && saved.refresh, "rotated-refresh");
});

test("failed mutations release the lock; waiting operations honor cancellation", async (t) => {
  const store = await temporaryStore(t);
  await assert.rejects(store.modify("x", async () => { throw new Error("test failure"); }), /test failure/);
  let unlock!: () => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { unlock = resolve; });
  const held = store.modify("x", async () => { started(); await gate; return { type: "api_key", key: "one" }; });
  await ready;
  const controller = new AbortController();
  const waiting = store.modify("x", async () => ({ type: "api_key", key: "two" }), { signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting);
  unlock();
  await held;
  assert.deepEqual(await store.read("x"), { type: "api_key", key: "one" });
});

test("invalid credential files fail without echoing secret JSON fragments", async (t) => {
  const store = await temporaryStore(t);
  await fs.writeFile(store.file, '{"secret":"never-print-this-key", INVALID');
  await assert.rejects(store.read("x"), (error: Error) => error.message.includes("Invalid auth.json") && !error.message.includes("never-print-this-key"));
  await fs.writeFile(store.file, JSON.stringify({ x: { type: "unknown", key: "never-print-this-key" } }));
  await assert.rejects(store.read("x"), /unsupported credential format/);
});
