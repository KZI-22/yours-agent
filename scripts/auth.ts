import "../server/env.js";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { createRegistry } from "../server/runtime.js";
import { credentialFile, FileCredentialStore } from "../server/credentials.js";

const file = credentialFile();
const store = new FileCredentialStore(file);
const models = createRegistry(process.env, store);
const [command = "status", providerId, authType] = process.argv.slice(2);
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());

async function main() {
  if (command === "status") {
    console.table(await store.list({ signal: controller.signal }));
    console.log("Login: npm run auth -- login <provider> [oauth|api_key]");
    console.log("Logout: npm run auth -- logout <provider>");
    return;
  }
  if (!["login", "logout"].includes(command)) throw new Error("Use status, login, or logout.");
  const provider = providerId ? models.getProvider(providerId) : undefined;
  if (!provider) throw new Error("Specify a valid provider ID; run npm run models for the list.");
  if (command === "logout") {
    await models.logout(provider.id, { signal: controller.signal });
    console.log(`Logged out: ${provider.id}`);
    return;
  }
  const type = authType ?? (provider.auth.oauth ? "oauth" : "api_key");
  if (type !== "oauth" && type !== "api_key") throw new Error("Auth method must be oauth or api_key.");
  if (!provider.auth[type === "oauth" ? "oauth" : "apiKey"]?.login) throw new Error("This provider does not support that login method; configure its environment variables instead.");
  if (!process.stdin.isTTY) throw new Error("Run login in an interactive terminal; configure API keys in .env for non-interactive use.");

  const deviceFile = path.join(path.dirname(file), "device-id");
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  try { await fs.writeFile(deviceFile, randomUUID(), { flag: "wx", mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const deviceId = (await fs.readFile(deviceFile, "utf8")).trim();
  let muted = false;
  const output = new Writable({ write(chunk, _encoding, callback) { if (!muted) process.stdout.write(chunk); callback(); } });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  rl.on("SIGINT", () => controller.abort());
  rl.once("close", () => controller.abort());
  try {
    await models.login(provider.id, type, {
      signal: controller.signal,
      prompt: async (prompt) => {
        if (prompt.type === "select") console.log(prompt.options.map((option) => `${option.id}: ${option.label}`).join("\n"));
        const secret = prompt.type === "secret";
        if (secret) { process.stdout.write(`${prompt.message}: `); muted = true; }
        try { return (await rl.question(secret ? "" : `${prompt.message}: `, { signal: prompt.signal ?? controller.signal })).trim(); }
        finally { muted = false; if (secret) process.stdout.write("\n"); }
      },
      notify: (event) => {
        if (event.type === "auth_url") console.log(`Open this URL to authorize:\n${event.url}`);
        else if (event.type === "device_code") console.log(`Open ${event.verificationUri} and enter ${event.userCode}`);
        else {
          console.log(event.message);
          if (event.type === "info") for (const link of event.links ?? []) console.log(link.url);
        }
      },
    }, { getDeviceId: () => deviceId, agentName: "Yours" });
  } finally { rl.close(); }
  console.log(`Logged in: ${provider.id}. Credentials saved privately in ${file}.`);
}

try { await main(); }
catch (error) { console.error(error instanceof Error ? error.message : "Authentication failed."); process.exitCode = 1; }
