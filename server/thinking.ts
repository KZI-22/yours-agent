import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function parseThinkingLevel(value: unknown): ThinkingLevel {
  if (typeof value !== "string" || !THINKING_LEVELS.includes(value as ThinkingLevel)) {
    throw new Error(`思考强度必须是：${THINKING_LEVELS.join(", ")}`);
  }
  return value as ThinkingLevel;
}
