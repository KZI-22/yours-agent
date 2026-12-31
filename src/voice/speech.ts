/** Turn streamed Markdown into speakable sentences for text-to-speech. */

export function toSpeech(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?(```|$)/g, "（代码略）")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+[.)]\s+/gm, "")
    .replace(/^\s*\|?\s*:?-{3,}.*$/gm, "")
    .replace(/\|/g, "，")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_]/g, "$1$2")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

const SPEAKABLE = /[\p{L}\p{N}]/u;
const BOUNDARY = /[。！？!?；;\n]|[.](?=\s|$)/g;
const SOFT_LIMIT = 160;

/**
 * Buffers streamed deltas and releases whole sentences. The first sentence is
 * released as early as possible so speech starts quickly; later ones are
 * grouped into chunks of a reasonable length to limit TTS requests.
 */
export class SpeechChunker {
  private buffer = "";
  private emitted = 0;

  push(delta: string): string[] {
    this.buffer += delta;
    return this.drain(false);
  }

  flush(): string[] {
    return this.drain(true);
  }

  reset() {
    this.buffer = "";
    this.emitted = 0;
  }

  private drain(final: boolean): string[] {
    const out: string[] = [];
    while (this.buffer) {
      // Never cut inside an unfinished code block; it is summarized as a whole.
      const fences = this.buffer.match(/```/g)?.length ?? 0;
      const limit = fences % 2 === 1 ? this.buffer.lastIndexOf("```") : this.buffer.length;
      const scope = this.buffer.slice(0, limit);
      const minimum = this.emitted === 0 ? 4 : 28;
      let cut = -1;
      BOUNDARY.lastIndex = 0;
      for (let match = BOUNDARY.exec(scope); match; match = BOUNDARY.exec(scope)) {
        const end = match.index + match[0].length;
        if (toSpeech(scope.slice(0, end)).length >= minimum) {
          cut = end;
          break;
        }
      }
      if (cut === -1 && scope.length > SOFT_LIMIT) {
        const soft = Math.max(scope.lastIndexOf("，", SOFT_LIMIT), scope.lastIndexOf(",", SOFT_LIMIT), scope.lastIndexOf(" ", SOFT_LIMIT));
        cut = soft > 20 ? soft + 1 : SOFT_LIMIT;
      }
      if (cut === -1) {
        if (!final) break;
        cut = this.buffer.length;
      }
      const piece = toSpeech(this.buffer.slice(0, cut));
      this.buffer = this.buffer.slice(cut);
      if (SPEAKABLE.test(piece)) {
        out.push(piece);
        this.emitted += 1;
      }
    }
    return out;
  }
}
