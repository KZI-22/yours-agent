/**
 * Personal-data patterns used only by the background curator.
 *
 * The chat agent may be explicitly asked to remember a phone number or an ID;
 * the background curator may not. These checks are intentionally conservative:
 * they block obvious identifiers and let the model summarize the underlying
 * fact without the identifier.
 */

const SENSITIVE_PATTERNS: RegExp[] = [
  // Mainland China mobile numbers.
  /(?<!\d)1[3-9]\d{9}(?!\d)/,
  // 18-digit mainland ID card numbers (the last character may be X).
  /(?<!\d)\d{17}[\dXx](?!\d)/,
  // Explicitly labelled student IDs.
  /(?:学号|student\s*id)\s*[:：]?\s*[A-Za-z0-9-]{4,}/i,
  // Explicitly labelled ID card numbers.
  /(?:身份证|id\s*card)\s*[:：]?\s*\d{15,18}[Xx]?/i,
  // Explicitly labelled phone numbers.
  /(?:电话|手机|tel|phone)\s*[:：]?\s*[\d][\d\s-]{6,}\d/i,
  // Email addresses.
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
];

export function containsSensitive(text: string): boolean {
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(text));
}

/** 1-based line numbers in `text` that look like personal identifiers. */
export function sensitiveLines(text: string): number[] {
  const lines = text.split(/\r?\n/);
  const hits: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (containsSensitive(lines[index])) hits.push(index + 1);
  }
  return hits;
}
