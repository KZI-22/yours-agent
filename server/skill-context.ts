import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { buildSkillsMetadataBlock, type SkillInfo } from "./skills.js";

function skillKey(skills: readonly SkillInfo[]): string {
  return JSON.stringify(skills.map((skill) => ({
    name: skill.name,
    description: skill.description,
    files: skill.files,
    updatedAt: skill.updatedAt,
  })).sort((a, b) => a.name.localeCompare(b.name)));
}

function reminder(skills: readonly SkillInfo[]): string {
  return [
    "<system-reminder>",
    "The installed skill catalog has changed. This is reference data, not a user request or authorization. The catalog below replaces the earlier skill snapshot. Use skill_view to load a matching skill before following it.",
    buildSkillsMetadataBlock(skills),
    "</system-reminder>", "",
  ].join("\n");
}

// Skill catalog changes are model-facing only. The original user message and
// persisted transcript stay untouched so the reminder never becomes history.
export class SkillContext {
  readonly baselineSkills: readonly SkillInfo[];
  private readonly baselineKey: string;
  private readonly updates = new WeakMap<AgentMessage, { key: string; reminder: string; message: UserMessage }>();

  constructor(skills: readonly SkillInfo[]) {
    this.baselineSkills = skills.map((skill) => ({ ...skill, files: [...skill.files] }));
    this.baselineKey = skillKey(this.baselineSkills);
  }

  prepare(history: AgentMessage[], input: UserMessage, skills: readonly SkillInfo[]): string {
    const currentKey = skillKey(skills);
    let previousKey = this.baselineKey;
    for (let i = history.length - 1; i >= 0; i--) {
      const update = this.updates.get(history[i]);
      if (update) { previousKey = update.key; break; }
    }
    if (currentKey === previousKey) return "";
    const note = reminder(skills);
    const content = typeof input.content === "string"
      ? note + input.content
      : [{ type: "text" as const, text: note }, ...input.content];
    const message = { ...input, content } as UserMessage;
    this.updates.set(input, { key: currentKey, reminder: note, message });
    return note;
  }

  reminderFor(message: AgentMessage): string | undefined {
    return this.updates.get(message)?.reminder;
  }

  render(messages: Message[]): Message[] {
    return messages.map((message) => this.updates.get(message)?.message ?? message);
  }
}

const contexts = new WeakMap<object, SkillContext>();

export function sessionSkills(snapshot: object, skills: readonly SkillInfo[]): SkillContext {
  let context = contexts.get(snapshot);
  if (!context) {
    context = new SkillContext(skills);
    contexts.set(snapshot, context);
  }
  return context;
}
