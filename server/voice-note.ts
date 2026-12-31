/**
 * Ephemeral instructions for real-time voice turns.
 *
 * The note is prepended to the current model input only. It must never become
 * part of the stored transcript: a later typed turn would otherwise inherit
 * "answer like speech" and "ask again if the transcription looks garbled",
 * even though that turn has nothing to do with voice mode.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";

export const VOICE_MODE_NOTE = [
  "<voice_mode>",
  "The user is talking to you in a real-time voice conversation: this message was transcribed from speech and your reply will be read aloud.",
  "Answer the way you would speak: natural spoken sentences, usually one to three unless the user asks for detail.",
  "Do not use Markdown, lists, tables, code blocks, emoji or URLs; describe them in words if they matter.",
  "If the transcription looks garbled or cut off, briefly ask the user to say it again.",
  "</voice_mode>",
].join("\n");

/**
 * A note plus the whitespace that followed it. The note is joined to the user
 * text with a blank line, so removing the separator as well keeps the original
 * message intact.
 */
const VOICE_MODE_PATTERN = /<voice_mode>[\s\S]*?<\/voice_mode>\s*/g;

/** Remove every voice-mode note from one text string. */
export function stripVoiceModeNote(text: string): string {
  if (!text.includes("<voice_mode>")) return text;
  return text.replace(VOICE_MODE_PATTERN, "").trimStart();
}

/**
 * Return a copy of `messages` with voice-mode notes removed from user
 * messages. Messages that contain no note keep their identity, so a history
 * without voice turns is not re-allocated on every model request.
 */
export function stripVoiceModeNotes(messages: AgentMessage[]): AgentMessage[] {
  let changed = false;

  const next = messages.map((message) => {
    if (message.role !== "user") return message;

    if (typeof message.content === "string") {
      const text = stripVoiceModeNote(message.content);
      if (text === message.content) return message;
      changed = true;
      return { ...message, content: text };
    }

    let contentChanged = false;
    const content: (TextContent | ImageContent)[] = [];
    for (const block of message.content) {
      if (block.type === "text") {
        const text = stripVoiceModeNote(block.text);
        if (text !== block.text) {
          contentChanged = true;
          if (text) content.push({ ...block, text });
          continue;
        }
      }
      content.push(block);
    }
    if (!contentChanged) return message;
    changed = true;
    return { ...message, content };
  });

  return changed ? next : messages;
}
