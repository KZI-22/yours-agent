import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  editWorkspaceFile,
  readWorkspaceFile,
  resolveWorkspacePath,
  truncateHead,
  writeWorkspaceFile,
} from "./local-tools.js";

function workspace(t: { after: (fn: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-local-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("resolveWorkspacePath keeps paths inside the workspace", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-path-"));
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "a");
    assert.equal(resolveWorkspacePath("a.txt", root), path.join(fs.realpathSync(root), "a.txt"));
    assert.equal(
      resolveWorkspacePath(path.join(root, "nested", "new.txt"), root),
      path.join(fs.realpathSync(root), "nested", "new.txt"),
    );
    assert.throws(() => resolveWorkspacePath("../outside.txt", root), /超出工作区/);
    assert.throws(() => resolveWorkspacePath("/etc/passwd", root), /超出工作区/);
    assert.throws(() => resolveWorkspacePath(".env", root), /敏感文件/);
    assert.throws(() => resolveWorkspacePath(".data/auth.json", root), /敏感文件/);
    assert.throws(() => resolveWorkspacePath(".data/permissions.json", root), /敏感文件/);
    for (const suffix of ["json", "sqlite", "sqlite-wal", "sqlite-shm", "sqlite-journal"]) {
      assert.throws(() => resolveWorkspacePath(`.data/background.${suffix}`, root), /敏感文件/);
    }
    assert.throws(() => resolveWorkspacePath(".git/config", root), /敏感文件/);
    assert.equal(resolveWorkspacePath(".env.example", root), path.join(fs.realpathSync(root), ".env.example"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveWorkspacePath refuses symlinks that escape the workspace", (t) => {
  const root = workspace(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "yours-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  fs.symlinkSync(outside, path.join(root, "link"), "junction");
  assert.throws(() => resolveWorkspacePath("link/secret.txt", root), /超出工作区/);
  assert.throws(() => resolveWorkspacePath("link", root), /超出工作区/);
});

test("readWorkspaceFile reads text and honours offset/limit", async (t) => {
  const root = workspace(t);
  const file = path.join(root, "notes.txt");
  fs.writeFileSync(file, "one\ntwo\nthree\nfour\n");

  const all = await readWorkspaceFile({ path: "notes.txt" }, root);
  assert.equal((all.content[0] as { text: string }).text, "one\ntwo\nthree\nfour\n");
  assert.equal(all.details.totalLines, 4);
  assert.equal(all.details.nextOffset, null);

  const slice = await readWorkspaceFile({ path: "notes.txt", offset: 2, limit: 2 }, root);
  assert.ok((slice.content[0] as { text: string }).text.startsWith("two\nthree"));
  assert.match((slice.content[0] as { text: string }).text, /还有 1 行/);
  assert.equal(slice.details.nextOffset, 4);

  const beyond = await readWorkspaceFile({ path: "notes.txt", offset: 1, limit: 10 }, root);
  assert.equal((beyond.content[0] as { text: string }).text, "one\ntwo\nthree\nfour\n");
});

test("readWorkspaceFile truncates long files and points at the next offset", async (t) => {
  const root = workspace(t);
  fs.writeFileSync(path.join(root, "big.txt"), Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`).join("\n"));
  const result = await readWorkspaceFile({ path: "big.txt" }, root);
  const text = (result.content[0] as { text: string }).text;
  assert.equal(result.details.truncated, true);
  assert.match(text, /line 2000/);
  assert.doesNotMatch(text, /line 2001/);
  assert.match(text, /显示第 1-2000 行，共 2500 行/);
  assert.match(text, /offset=2001/);
  assert.equal(result.details.nextOffset, 2001);
});

test("truncateHead respects the byte cap without splitting a line", () => {
  const text = "a".repeat(40) + "\n" + "b".repeat(80);
  const result = truncateHead(text, 10, 50);
  assert.equal(result.truncated, true);
  assert.equal(result.truncatedBy, "bytes");
  assert.equal(result.content, "a".repeat(40));
});

test("writeWorkspaceFile creates parent directories and overwrites", async (t) => {
  const root = workspace(t);
  const result = await writeWorkspaceFile({ path: "nested/dir/file.txt", content: "hello" }, root);
  assert.equal(result.details.bytes, 5);
  assert.equal(fs.readFileSync(path.join(root, "nested/dir/file.txt"), "utf8"), "hello");
  await writeWorkspaceFile({ path: "nested/dir/file.txt", content: "bye" }, root);
  assert.equal(fs.readFileSync(path.join(root, "nested/dir/file.txt"), "utf8"), "bye");
  await assert.rejects(() => writeWorkspaceFile({ path: "../escape.txt", content: "x" }, root), /超出工作区/);
});

test("editWorkspaceFile replaces unique blocks in one call", async (t) => {
  const root = workspace(t);
  const file = path.join(root, "code.ts");
  fs.writeFileSync(file, "const a = 1;\nconst b = 2;\n");
  const result = await editWorkspaceFile(
    {
      path: "code.ts",
      edits: [
        { oldText: "const a = 1;", newText: "const a = 10;" },
        { oldText: "const b = 2;", newText: "const b = 20;" },
      ],
    },
    root,
  );
  assert.equal(result.details.blocks, 2);
  assert.equal(fs.readFileSync(file, "utf8"), "const a = 10;\nconst b = 20;\n");
});

test("editWorkspaceFile rejects missing, duplicate and overlapping matches", async (t) => {
  const root = workspace(t);
  const file = path.join(root, "code.ts");
  fs.writeFileSync(file, "same\nsame\n");
  await assert.rejects(
    () => editWorkspaceFile({ path: "code.ts", edits: [{ oldText: "nope", newText: "x" }] }, root),
    /未在文件中找到/,
  );
  await assert.rejects(
    () => editWorkspaceFile({ path: "code.ts", edits: [{ oldText: "same", newText: "x" }] }, root),
    /出现多次/,
  );
  fs.writeFileSync(file, "abcdef");
  await assert.rejects(
    () =>
      editWorkspaceFile(
        {
          path: "code.ts",
          edits: [
            { oldText: "abcd", newText: "x" },
            { oldText: "cdef", newText: "y" },
          ],
        },
        root,
      ),
    /重叠/,
  );
});

test("editWorkspaceFile preserves CRLF line endings and a BOM", async (t) => {
  const root = workspace(t);
  const file = path.join(root, "win.txt");
  fs.writeFileSync(file, "\uFEFFalpha\r\nbeta\r\n", "utf8");
  await editWorkspaceFile(
    { path: "win.txt", edits: [{ oldText: "beta", newText: "gamma\ndelta" }] },
    root,
  );
  const content = fs.readFileSync(file, "utf8");
  assert.ok(content.startsWith("\uFEFF"));
  assert.equal(content.slice(1), "alpha\r\ngamma\r\ndelta\r\n");
});
