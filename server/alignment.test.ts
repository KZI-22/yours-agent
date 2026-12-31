import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  readAlignment,
  readAlignmentForPrompt,
  writeAlignment,
} from "./alignment.js";
import { sessionMemory, releaseSessionMemory } from "./memory.js";
import { buildSystemPrompt } from "./prompt.js";

test("alignment refreshes between turns without unpinning either profile", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-alignment-"));
  t.after(() => {
    releaseSessionMemory("existing");
    fs.rmSync(root, { recursive: true });
  });
  const pinned = sessionMemory("existing", root);
  const prompt = () =>
    buildSystemPrompt({
      memory: sessionMemory("existing", root),
      alignment: readAlignmentForPrompt(root),
    });
  assert.doesNotMatch(prompt(), /interaction_alignment/);
  const initial = readAlignment(root);
  const saved = await writeAlignment(
    "- Lead with the answer.",
    initial.revision,
    root,
  );
  assert.equal(sessionMemory("existing", root), pinned);
  assert.match(
    prompt(),
    /<interaction_alignment>\n- Lead with the answer\.\n<\/interaction_alignment>/,
  );
  assert.equal(
    (await writeAlignment(saved.content, saved.revision, root)).updatedAt,
    saved.updatedAt,
  );
  await assert.rejects(writeAlignment("stale", initial.revision, root));
  for (const bad of [
    "x".repeat(5001),
    "</interaction_alignment>",
    "user@example.org",
    "password=notarealpassword",
  ]) {
    await assert.rejects(writeAlignment(bad, saved.revision, root));
  }
  assert.equal(readAlignment(root).content, saved.content);
  fs.writeFileSync(saved.path, "</interaction_alignment>");
  assert.doesNotMatch(prompt(), /interaction_alignment/);
});
