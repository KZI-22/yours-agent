/**
 * Emoji reactions on the user's latest message.
 *
 * The `react` tool lets the model tap a reaction onto the user's message before
 * (or instead of) writing text. Reactions are shown as a small badge on the
 * user bubble and stored on that user message; they never appear in the
 * tool-call log, so a reaction-only turn reads like a silent tapback.
 *
 * Supported values are one Unicode emoji or one registered custom identifier
 * (currently only the caring `hatch:heart_v1`). Custom identifiers are stored
 * as the glyph they render to, since Yours has no custom reaction picker of its
 * own.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, str } from "@earendil-works/pi-schema";

/** Custom reaction identifiers the model may pass, mapped to their display glyph. */
export const CUSTOM_REACTIONS: Record<string, string> = {
  "hatch:heart_v1": "❤️",
};

export const REACTION_MAX_LENGTH = 64;

export interface ReactionResult {
  /** The glyph stored on the user message and rendered in the UI. */
  emoji: string;
  /** True when the model passed a custom identifier instead of a Unicode emoji. */
  custom: boolean;
}

const graphemeSegmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

/** Split into user-perceived characters so ZWJ sequences and flags count as one. */
export function graphemes(value: string): string[] {
  return [...graphemeSegmenter.segment(value)].map((part) => part.segment);
}

const EMOJI_PATTERN = /[\p{Extended_Pictographic}\p{Regional_Indicator}⃣]/u;

/**
 * Validate one reaction value.
 *
 * Accepts a single Unicode emoji (including flags, skin tones and ZWJ
 * sequences) or a supported custom identifier. Returns the glyph to store and
 * render, or throws with a message the model can act on.
 */
export function normalizeReaction(raw: string): ReactionResult {
  const value = raw.trim();
  if (!value) throw new Error("emoji cannot be empty; pass exactly one emoji or reaction identifier.");
  if (value.length > REACTION_MAX_LENGTH) {
    throw new Error(`reaction value is too long (max ${REACTION_MAX_LENGTH} characters).`);
  }
  const custom = CUSTOM_REACTIONS[value];
  if (custom) return { emoji: custom, custom: true };

  const parts = graphemes(value);
  if (parts.length !== 1) {
    throw new Error("pass exactly one emoji, not text and not multiple emoji.");
  }
  if (!EMOJI_PATTERN.test(parts[0])) {
    throw new Error(
      "that is not an emoji; pass a single Unicode emoji or a supported custom reaction identifier such as hatch:heart_v1.",
    );
  }
  return { emoji: parts[0], custom: false };
}

const reactParameters = obj({
  emoji: str({
    minLength: 1,
    maxLength: REACTION_MAX_LENGTH,
    description:
      "Exactly one reaction value: a contextually appropriate Unicode emoji, or a supported custom reaction identifier such as hatch:heart_v1.",
  }),
});

export const reactTool: AgentTool<typeof reactParameters> = {
  name: "react",
  label: "react",
  description:
    "Attach one emoji reaction to the user's latest message. Before every direct reply, decide whether this message deserves a reaction: a reaction is separate from your text reply and does not need to be requested, just as a person taps a reaction on a message they like, find funny, are moved by, or that has an obvious emoji match. React only when the message genuinely earns it; reacting to everything makes reactions meaningless. Good moments: jokes, warm messages, small wins, good news, and concrete things such as a place, food or plan with an obvious specific emoji, which you should prefer over a generic one. For sad or vulnerable messages use the caring reaction hatch:heart_v1, never celebratory, playful or flirtatious reactions. Call this before writing your text reply. You may also reply with text only, or react without any text when words would add nothing.",
  parameters: reactParameters,
  executionMode: "sequential",
  execute: async (_toolCallId, params) => {
    const reaction = normalizeReaction(params.emoji);
    return {
      content: [
        {
          type: "text",
          text: `Reacted ${reaction.emoji} to the user's latest message. Do not mention the reaction in your reply unless the user asks.`,
        },
      ],
      details: { emoji: reaction.emoji, custom: reaction.custom },
    };
  },
};
