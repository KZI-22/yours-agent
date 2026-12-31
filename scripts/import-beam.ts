/** Import the BEAM 100K histories in a standalone process, without starting Yours. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { json } from "node:stream/consumers";
import type { ChatMessage } from "../server/store.js";

const source = "https://datasets-server.huggingface.co/rows?dataset=Mohammadta%2FBEAM&config=default&split=100K&offset=0&length=100";

function messagesForDay(turns: unknown, day: number): ChatMessage[] {
  assert(Array.isArray(turns) && turns.length && turns.length % 2 === 0, "Incomplete BEAM day");
  const anchor = turns[0]?.time_anchor;
  assert(typeof anchor === "string" && /^[A-Z][a-z]+-\d{2}-\d{4}$/.test(anchor), "Missing BEAM date");
  // The source gives a date, not times. Use local noon plus one second per message.
  const date = new Date(`${anchor.replaceAll("-", " ")} 12:00:00`);
  const month = date.toLocaleString("en-US", { month: "long" });
  assert.equal(`${month}-${String(date.getDate()).padStart(2, "0")}-${date.getFullYear()}`, anchor);
  return turns.map((turn, i) => {
    const role = i % 2 === 0 ? "user" : "assistant";
    assert(turn?.role === role && typeof turn.content === "string" && turn.content.trim(), "Invalid BEAM turn");
    assert(i === 0 || turn.time_anchor == null, "Unexpected additional date anchor");
    return { id: `beam-${day}-${i}`, role, content: turn.content, createdAt: date.getTime() + i * 1000 };
  });
}

function histories(data: unknown) {
  assert(data && typeof data === "object" && "rows" in data && Array.isArray(data.rows));
  assert("num_rows_total" in data && data.rows.length === data.num_rows_total && data.rows.length > 0,
    "Expected the complete BEAM split");
  const seen = new Set<string>();
  return data.rows.map(({ row, truncated_cells }) => {
    assert(Array.isArray(truncated_cells) && !truncated_cells.includes("chat"), "Truncated BEAM chat");
    const id = row.conversation_id;
    assert(typeof id === "string" && /^\d+$/.test(id) && !seen.has(id), "Invalid or duplicate BEAM id");
    seen.add(id);
    const chat: unknown = row.chat;
    assert(Array.isArray(chat) && chat.length);
    return { id, days: chat.map(messagesForDay) };
  });
}

async function main() {
  assert(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === "--stdin"),
    "Usage: node --import tsx scripts/import-beam.ts [--stdin]");
  const response = process.argv[2] === "--stdin" ? null : await fetch(source, { signal: AbortSignal.timeout(60_000) });
  if (response && !response.ok) throw new Error(`BEAM download failed: HTTP ${response.status}`);
  const cases = histories(response ? await response.json() : await json(process.stdin));
  const base = path.join(homedir(), "yours-evals");
  await mkdir(base, { recursive: true, mode: 0o700 });
  const run = await mkdtemp(path.join(base, "beam-100K-"));
  // env.ts resolves .env and DATA_DIR at import time. Never load the live project environment.
  process.chdir(run);
  const store = await import("../server/store.js");
  const conversations = [];
  for (const { id, days } of cases) {
    const directory = `conversation-${id}`;
    const root = path.join(run, directory, ".data");
    await store.configureStoreForTests(root);
    await store.loadSessions();
    const sessions = days.map((messages, i) => {
      const session = store.createSession(`BEAM ${id} / ${i + 1}`);
      session.messages = messages;
      session.createdAt = messages[0].createdAt;
      session.updatedAt = messages.at(-1)!.createdAt;
      return session;
    });
    await store.flushNow();
    await store.configureStoreForTests(root);
    await store.loadSessions();
    assert.equal(store.allSessions().length, sessions.length);
    for (const session of sessions) assert.deepEqual(store.getSession(session.id), session);
    conversations.push({ id, directory, sessions: sessions.length, messages: days.flat().length });
  }
  const manifest = {
    source: response ? source : "stdin", revision: response?.headers.get("x-revision") ?? null,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, conversations,
  };
  await writeFile(path.join(run, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
  console.log(run);
}

await main();
