import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

function tempRoot(t: { after: (fn: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-store-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function jsonlRecords(file: string): Array<{ t: string; v: unknown }> {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { t: string; v: unknown });
}

test("a reply arriving during a JSONL write is saved on the next flush", async (t) => {
  const root = tempRoot(t);
  const store = await import("./store.js");
  await store.configureStoreForTests(root);
  await store.loadSessions();
  const session = store.createSession();
  store.appendMessage(session, { id: "q", role: "user", content: "Hello", createdAt: 1 });
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, "rename", async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    if (String(args[1]).endsWith(`session-${session.id}.jsonl`)) {
      store.appendMessage(session, { id: "a", role: "assistant", content: "Reply", createdAt: 2 });
      store.setPiMessages(session, [{ role: "assistant", content: "Reply" }]);
    }
  });
  await store.flushNow();
  await store.flushNow();
  await store.configureStoreForTests(root);
  await store.loadSessions();
  const restored = store.getSession(session.id)!;
  assert.deepEqual(restored.messages.map(message => message.id), ["q", "a"]);
  assert.deepEqual(restored.piMessages, [{ role: "assistant", content: "Reply" }]);
});

test("sessions migrate to per-session JSONL and append only new records", async (t) => {
  const root = tempRoot(t);
  const legacy = [
    {
      id: "s1",
      title: "First",
      createdAt: 1,
      updatedAt: 2,
      messages: [{ id: "m1", role: "user", content: "hi", createdAt: 1 }],
      piMessages: [{ role: "user", content: "hi" }],
    },
    {
      id: "s2",
      title: "Second",
      createdAt: 3,
      updatedAt: 4,
      messages: [],
      piMessages: [],
    },
  ];
  fs.writeFileSync(path.join(root, "sessions.json"), JSON.stringify(legacy), "utf8");

  const store = await import("./store.js");
  await store.configureStoreForTests(root);
  await store.loadSessions();

  const dir = path.join(root, "sessions");
  assert.deepEqual(
    store.listSessions().map((session) => session.id).sort(),
    ["s1", "s2"],
  );
  assert.ok(fs.existsSync(path.join(root, "sessions.json.migrated")));
  assert.ok(fs.existsSync(path.join(dir, "index.json")));
  const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")) as Array<{
    id: string;
    title: string;
  }>;
  assert.deepEqual(index.map((entry) => entry.id).sort(), ["s1", "s2"]);

  const file = path.join(dir, "session-s1.jsonl");
  const before = fs.readFileSync(file, "utf8");
  assert.deepEqual(jsonlRecords(file).map((record) => record.t), ["s", "m", "p"]);

  // A normal turn extends both arrays: the existing bytes stay, new records append.
  const session = store.getSession("s1")!;
  store.appendMessage(session, {
    id: "m2",
    role: "assistant",
    content: "hello",
    createdAt: 5,
  });
  store.setPiMessages(session, [
    session.piMessages[0],
    { role: "assistant", content: "hello" },
  ]);
  await store.flushNow();

  const after = fs.readFileSync(file, "utf8");
  assert.ok(after.startsWith(before));
  const appended = jsonlRecords(file);
  assert.deepEqual(appended.map((record) => record.t), ["s", "m", "p", "m", "p"]);
  assert.equal((appended[3].v as { id: string }).id, "m2");

  // Replacing the raw transcript prefix is not an append: rewrite the file.
  store.setPiMessages(session, [{ role: "user", content: "different" }]);
  await store.flushNow();
  const records = jsonlRecords(file);
  assert.equal(records.filter((record) => record.t === "s").length, 1);
  assert.deepEqual(
    records.filter((record) => record.t === "p").map((record) => record.v),
    [{ role: "user", content: "different" }],
  );
  assert.equal(records.filter((record) => record.t === "m").length, 2);

  // A rename only changes the small index; the JSONL file is untouched.
  const beforeRename = fs.readFileSync(file, "utf8");
  store.renameSession("s1", "Renamed");
  await store.flushNow();
  assert.equal(fs.readFileSync(file, "utf8"), beforeRename);
  const renamed = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")) as Array<{
    id: string;
    title: string;
  }>;
  assert.equal(renamed.find((entry) => entry.id === "s1")?.title, "Renamed");

  // Deleting removes both the file and the index entry.
  store.deleteSession("s1");
  await store.flushNow();
  assert.equal(fs.existsSync(file), false);
  const remaining = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")) as Array<{
    id: string;
  }>;
  assert.deepEqual(remaining.map((entry) => entry.id), ["s2"]);
});
