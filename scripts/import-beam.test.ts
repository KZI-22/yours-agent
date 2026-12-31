import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const command = fileURLToPath(new URL("import-beam.ts", import.meta.url));
const tsx = import.meta.resolve("tsx");

function row(id: string) {
  return {
    truncated_cells: [] as string[],
    row: {
      conversation_id: id, questions: ["hidden"], persona: "hidden",
      chat: [[
        { role: "user", content: `user ${id}`, time_anchor: "March-15-2024", question_type: "hidden" },
        { role: "assistant", content: `reply ${id}`, time_anchor: null },
      ]],
    },
  };
}

function run(home: string, rows: ReturnType<typeof row>[]) {
  return spawnSync(process.execPath, ["--import", tsx, command, "--stdin"], {
    cwd: home, encoding: "utf8", input: JSON.stringify({ rows, num_rows_total: rows.length }),
    env: { HOME: home, YOURS_MEMORY_DIR: path.join(home, ".data"), TZ: "Asia/Shanghai" },
  });
}

test("each run and conversation has its own store, with only chat content and anchored dates", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "beam-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const live = path.join(home, ".data");
  await mkdir(live);
  await writeFile(path.join(live, "memory.md"), "personal");
  for (let i = 0; i < 2; i++) {
    const result = run(home, [row("1"), row("2")]);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.deepEqual(await readdir(live), ["memory.md"]);
  assert.equal(await readFile(path.join(live, "memory.md"), "utf8"), "personal");
  const base = path.join(home, "yours-evals");
  const runs = await readdir(base);
  assert.equal(runs.length, 2);
  for (const name of runs) {
    for (const id of ["1", "2"]) {
      const dir = path.join(base, name, `conversation-${id}`, ".data", "sessions");
      const index = JSON.parse(await readFile(path.join(dir, "index.json"), "utf8"));
      assert.equal(index.length, 1);
      assert.equal(index[0].createdAt, Date.parse("2024-03-15T12:00:00+08:00"));
      assert.equal(index[0].updatedAt, index[0].createdAt + 1000);
      const data = await readFile(path.join(dir, `session-${index[0].id}.jsonl`), "utf8");
      assert.doesNotMatch(data, /hidden|personal/);
      assert.deepEqual(data.trim().split("\n").slice(1).map(line => JSON.parse(line).v.content),
        [`user ${id}`, `reply ${id}`]);
    }
  }
});

test("reject truncated or unsafe conversations before writing any histories", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "beam-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const incomplete = row("2");
  incomplete.truncated_cells.push("chat");
  for (const bad of [incomplete, row("../live"), row("1")]) {
    assert.notEqual(run(home, [row("1"), bad]).status, 0);
  }
  assert.deepEqual(await readdir(home), []);
});
