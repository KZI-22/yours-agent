import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { buildSystemPrompt } from "./prompt.js";
import {
  buildSkillsPromptSection,
  createSkillViewTool,
  parseSkillDocument,
  resolveSkillPath,
  scanSkills,
  viewSkill,
} from "./skills.js";
import { SkillContext } from "./skill-context.js";

function workspace(t: { after: (fn: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yours-skills-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeSkill(
  root: string,
  dir: string,
  frontmatter: string,
  body = "# Instructions\n\nDo the thing.\n",
  files: Record<string, string> = {},
): string {
  const directory = path.join(root, dir);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "SKILL.md"), `---\n${frontmatter}\n---\n\n${body}`);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(directory, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return directory;
}

function text(result: { content: Array<{ type: string; text: string }> }): string {
  return result.content.map((block) => block.text).join("");
}

test("a scoped skill_view cannot load skills from another root", async (t) => {
  const root = workspace(t);
  const chat = path.join(root, "chat");
  const feed = path.join(root, "feed");
  writeSkill(chat, "chat-skill", "name: chat-skill\ndescription: chat");
  writeSkill(feed, "feed-skill", "name: feed-skill\ndescription: feed");
  const tool = createSkillViewTool(feed);
  const loaded = await tool.execute("call-1", { name: "feed-skill" }, undefined);
  const loadedText = loaded.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
  assert.match(loadedText, /# Skill: feed-skill/);
  await assert.rejects(
    tool.execute("call-1", { name: "chat-skill" }, undefined),
    /没有找到技能/,
  );
});

test("parseSkillDocument splits frontmatter from the body", () => {
  const parsed = parseSkillDocument(
    "---\nname: demo\ndescription: 'A demo skill'\n---\n\n# Body\n\nText.\n",
  );
  assert.equal(parsed.fields.name, "demo");
  assert.equal(parsed.fields.description, "A demo skill");
  assert.equal(parsed.body, "# Body\n\nText.\n");

  const plain = parseSkillDocument("# No frontmatter\n");
  assert.deepEqual(plain.fields, {});
  assert.equal(plain.body, "# No frontmatter\n");

  const unterminated = parseSkillDocument("---\nname: demo\n\nbody");
  assert.equal(unterminated.fields.name, undefined);
  assert.match(unterminated.body, /name: demo/);
});

test("parseSkillDocument handles block scalars and multiline quoted values", () => {
  const parsed = parseSkillDocument(
    [
      "---",
      "description: >",
      "  folded text",
      "  on two lines",
      "notes: |",
      "  line one",
      "  line two",
      "name: 'a",
      "  long name'",
      "---",
      "body",
    ].join("\n"),
  );
  assert.equal(parsed.fields.description, "folded text on two lines");
  assert.equal(parsed.fields.notes, "line one\nline two");
  assert.equal(parsed.fields.name, "a long name");
  assert.equal(parsed.body, "body");
});

test("scanSkills reads metadata, bundled files and skips broken entries", (t) => {
  const root = workspace(t);
  writeSkill(root, "alpha", "name: alpha\ndescription: First skill.", "# Alpha\n", {
    "references/guide.md": "guide",
    "scripts/run.sh": "echo hi",
  });
  writeSkill(root, "beta", "description: Dir-named skill.");
  writeSkill(root, "agent-browser", "name: agent-browser\nhidden: true\ndescription: Worker only.");
  fs.mkdirSync(path.join(root, "no-entry"));
  fs.mkdirSync(path.join(root, ".hidden"));
  writeSkill(root, "bad name", "name: bad name\ndescription: Invalid.");
  writeSkill(root, "dupe", "name: alpha\ndescription: Duplicate.");

  const scan = scanSkills(root);
  assert.deepEqual(scan.skills.map((skill) => skill.name), ["alpha", "beta"]);
  const alpha = scan.skills[0];
  assert.equal(alpha.description, "First skill.");
  assert.deepEqual(alpha.files, ["references/guide.md", "scripts/run.sh"]);
  assert.equal(scan.skills[1].description, "Dir-named skill.");
  assert.match(scan.errors.join("\n"), /重复/);
  assert.match(scan.errors.join("\n"), /名称不合法/);
});

test("scanSkills picks up edits without a restart (mtime/size cache)", (t) => {
  const root = workspace(t);
  writeSkill(root, "live", "name: live\ndescription: Old text.");

  const first = scanSkills(root);
  assert.equal(first.skills[0].description, "Old text.");

  fs.writeFileSync(
    path.join(root, "live", "SKILL.md"),
    "---\nname: live\ndescription: New text, edited in place.\n---\n\nbody\n",
  );
  const second = scanSkills(root);
  assert.equal(second.skills[0].description, "New text, edited in place.");
});

test("scanSkills follows symlinked skill directories", (t) => {
  const root = workspace(t);
  const source = fs.mkdtempSync(path.join(os.tmpdir(), "yours-skill-source-"));
  t.after(() => fs.rmSync(source, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(source, "SKILL.md"),
    "---\nname: linked\ndescription: Linked skill.\n---\n\nlinked body\n",
  );
  fs.symlinkSync(source, path.join(root, "linked"), "junction");

  const scan = scanSkills(root);
  assert.deepEqual(scan.skills.map((skill) => skill.name), ["linked"]);
  assert.match(text(viewSkill({ name: "linked" }, scan)), /linked body/);
});

test("a missing skills directory is empty, not an error", () => {
  const scan = scanSkills(path.join(os.tmpdir(), `yours-missing-${process.pid}-${Date.now()}`));
  assert.deepEqual(scan.skills, []);
  assert.deepEqual(scan.errors, []);
});

test("viewSkill returns SKILL.md body plus the bundled file list", (t) => {
  const root = workspace(t);
  writeSkill(root, "alpha", "name: alpha\ndescription: First skill.", "# Alpha body\n", {
    "references/guide.md": "guide text",
  });
  const result = viewSkill({ name: "alpha" }, scanSkills(root));
  const output = text(result);
  assert.match(output, /# Skill: alpha/);
  assert.match(output, /First skill\./);
  assert.match(output, /- references\/guide\.md/);
  assert.match(output, /# Alpha body/);
  assert.doesNotMatch(output, /description: First skill/);
  assert.equal(result.details.path, null);
  assert.deepEqual(result.details.files, ["references/guide.md"]);
});

test("viewSkill reads a bundled reference and directory listings", (t) => {
  const root = workspace(t);
  writeSkill(root, "alpha", "name: alpha\ndescription: d", "body", {
    "references/guide.md": "guide text",
    "references/nested/deep.md": "deep",
  });
  const scan = scanSkills(root);

  const file = viewSkill({ name: "alpha", path: "./references/guide.md" }, scan);
  const fileText = text(file);
  assert.match(fileText, /File: references\/guide\.md/);
  assert.match(fileText, /guide text/);
  assert.equal(file.details.path, "references/guide.md");

  const dir = viewSkill({ name: "alpha", path: "references" }, scan);
  assert.match(text(dir), /references\/guide\.md/);
  assert.match(text(dir), /references\/nested\/deep\.md/);
  assert.match(text(dir), /这是一个目录/);

  const caseInsensitive = viewSkill({ name: "ALPHA" }, scan);
  assert.match(text(caseInsensitive), /# Alpha body|body/);
});

test("viewSkill rejects paths that escape the skill directory", (t) => {
  const root = workspace(t);
  const directory = writeSkill(root, "alpha", "name: alpha\ndescription: d");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "yours-skill-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  fs.symlinkSync(outside, path.join(directory, "link"), "junction");

  assert.throws(() => resolveSkillPath(directory, "../secret.txt"), /超出技能目录/);
  assert.throws(() => resolveSkillPath(directory, path.join(outside, "secret.txt")), /超出技能目录/);
  assert.throws(() => resolveSkillPath(directory, "link/secret.txt"), /超出技能目录/);

  const scan = scanSkills(root);
  assert.throws(() => viewSkill({ name: "alpha", path: "link/secret.txt" }, scan), /超出技能目录/);
});

test("viewSkill reports unknown skills and missing files with hints", (t) => {
  const root = workspace(t);
  writeSkill(root, "alpha", "name: alpha\ndescription: d", "body", { "a.md": "x" });
  const scan = scanSkills(root);

  assert.throws(() => viewSkill({ name: "nope" }, scan), /没有找到技能「nope」.*可用技能：alpha/);
  assert.throws(
    () => viewSkill({ name: "alpha", path: "missing.md" }, scan),
    /没有这个文件：missing\.md[\s\S]*a\.md/,
  );
});

test("buildSkillsPromptSection wraps metadata in available_skills", () => {
  const section = buildSkillsPromptSection([
    {
      name: "demo",
      description: "Use <this> & that.",
      directory: "/tmp/demo",
      files: [],
      updatedAt: 0,
    },
  ]);
  assert.match(section, /<available_skills>/);
  assert.match(section, /<name>demo<\/name>/);
  assert.match(section, /Use &lt;this&gt; &amp; that\./);
  assert.match(section, /<\/available_skills>/);
});

test("skill context keeps the baseline stable and adds a model-only replacement reminder", () => {
  const oldSkill = { name: "old", description: "Old skill", directory: "/tmp/old", files: ["SKILL.md"], updatedAt: 1 };
  const newSkill = { name: "new", description: "New skill", directory: "/tmp/new", files: ["SKILL.md"], updatedAt: 2 };
  const context = new SkillContext([oldSkill]);
  const first = { role: "user" as const, content: "hello", timestamp: 1 };
  const second = { ...first, timestamp: 2 };
  assert.equal(context.prepare([], first, [oldSkill]), "");
  const reminder = context.prepare([first], second, [oldSkill, newSkill]);
  assert.match(reminder, /<system-reminder>/);
  assert.match(reminder, /<name>new<\/name>/);
  const rendered = context.render([second]);
  assert.match(JSON.stringify(rendered), /new/);
  assert.equal(second.content, "hello");
  assert.deepEqual(context.baselineSkills.map((skill) => skill.name), ["old"]);
});

test("the system prompt lists skills only when skill_view is enabled", () => {
  const skill = {
    name: "demo",
    description: "Demo skill.",
    directory: "/tmp/demo",
    files: [],
    updatedAt: 0,
  };
  const withSkills = buildSystemPrompt({
    now: new Date(2026, 0, 2),
    toolsEnabled: true,
    skillsEnabled: true,
    skills: [skill],
  });
  assert.match(withSkills, /skill_view/);
  assert.match(withSkills, /<available_skills>/);
  assert.match(withSkills, /Demo skill\./);

  const without = buildSystemPrompt({
    now: new Date(2026, 0, 2),
    toolsEnabled: true,
    skills: [skill],
  });
  assert.doesNotMatch(without, /<available_skills>/);
  assert.doesNotMatch(without, /skill_view/);
});
