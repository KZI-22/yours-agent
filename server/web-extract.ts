/**
 * Fetch a web page and extract its readable body text and declared cover image.
 *
 * Uses Readability over linkedom's DOM. HTML is decoded with the charset
 * advertised by the response or the document itself so GBK/Big5 pages do not
 * turn into mojibake. Downloads are capped to keep a bad URL from exhausting
 * memory.
 */

import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";
const TIMEOUT_MS = 20_000;
const MAX_BYTES = 8 * 1024 * 1024;

export interface WebCoverImage {
  url: string;
  alt?: string;
}

export interface ExtractResult {
  /** Final URL after redirects. */
  url: string;
  title: string;
  text: string;
  coverImage?: WebCoverImage;
  coverCandidates?: WebCoverImage[];
  siteName?: string;
  byline?: string;
  lang?: string;
}

function combineSignals(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function detectCharset(bytes: Uint8Array, contentType: string): string {
  const fromHeader = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
  if (fromHeader) return fromHeader;
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
  const fromMeta =
    /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head) ??
    /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([\w-]+)/i.exec(head);
  return fromMeta?.[1] ?? "utf-8";
}

function decode(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

async function readLimited(response: Response): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_BYTES) throw new Error(`页面太大（${declared} bytes）`);
  if (!response.body) return new Uint8Array(await response.arrayBuffer());

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error(`页面超过 ${MAX_BYTES} bytes，已停止下载`);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function normalize(text: string): string {
  return text
    .replace(/[\u00a0\u3000]/g, " ")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractCoverImage(
  document: ReturnType<typeof parseHTML>["document"],
  baseUrl: string,
): WebCoverImage | undefined {
  const metas = [...document.querySelectorAll("meta")];
  const content = (attribute: "name" | "property", name: string) =>
    metas.find((meta) => meta.getAttribute(attribute)?.trim().toLowerCase() === name)
      ?.getAttribute("content")?.trim();
  const raw =
    content("property", "og:image:secure_url") ||
    content("property", "og:image:url") ||
    content("property", "og:image") ||
    content("name", "twitter:image") ||
    content("name", "twitter:image:src") ||
    content("property", "twitter:image") ||
    document.querySelector('link[rel~="image_src"]')?.getAttribute("href")?.trim();
  if (!raw) return undefined;

  let url: URL;
  try {
    url = new URL(raw, baseUrl);
  } catch {
    return undefined;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    return undefined;
  }
  const alt = content("property", "og:image:alt") || content("name", "twitter:image:alt");
  return { url: url.toString(), ...(alt ? { alt } : {}) };
}

/** Resolve a body image path against the final URL; only http(s), no credentials. */
function resolveImageUrl(raw: string | null | undefined, baseUrl: string): string | undefined {
  const value = raw?.trim();
  if (!value || /^(data|javascript|blob):/i.test(value)) return undefined;
  try {
    const url = new URL(value, baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

/** Site logos and placeholders make a poor cover image. */
function looksGenericImage(imageUrl: string): boolean {
  try {
    const pathname = new URL(imageUrl).pathname;
    return /(?:^|[/_.-])(logo|favicon|icon|avatar|placeholder|default|spacer|pixel|tracking)(?:[/_.-]|$)/i.test(
      pathname,
    );
  } catch {
    return false;
  }
}

/** Keep the declared preview and a few distinct article images for visual review. */
function articleImages(
  declared: WebCoverImage | undefined,
  html: string | null | undefined,
  baseUrl: string,
) {
  const candidates = declared ? [declared] : [];
  const { document } = parseHTML(html ?? "");
  for (const image of document.querySelectorAll("img")) {
    const raw =
      image.getAttribute("src") ??
      image.getAttribute("data-src") ??
      image.getAttribute("data-original");
    const url = resolveImageUrl(raw, baseUrl);
    if (!url || /\.svg(?:[?#]|$)/i.test(url) || looksGenericImage(url)) continue;
    const width = Number(image.getAttribute("width") ?? 0);
    const height = Number(image.getAttribute("height") ?? 0);
    if (width > 0 && width < 120) continue;
    if (height > 0 && height < 80) continue;
    const alt = image.getAttribute("alt")?.trim();
    if (candidates.some((item) => item.url === url)) continue;
    candidates.push({ url, ...(alt ? { alt } : {}) });
    if (candidates.length === 5) break;
  }
  return { coverImage: candidates[0], coverCandidates: candidates };
}

/** Pure HTML → readable text and declared cover image, exported for tests. */
export function extractReadable(
  html: string,
  url: string,
): Omit<ExtractResult, "url"> {
  const { document } = parseHTML(html);
  const fallbackTitle = document.querySelector("title")?.textContent?.trim() ?? "";
  const coverImage = extractCoverImage(document, url);
  // Readability can strip the surrounding class names that mark promotional images.
  for (const image of document.querySelectorAll("img")) {
    for (let node: typeof image.parentElement = image; node && node !== document.body; node = node.parentElement) {
      const hint = [node.getAttribute("class"), node.id, node.getAttribute("alt")].join(" ");
      if (/qrcode|qr[-_ ]?code|appendqr|二维码|扫码|app下载|app[-_ ]?download|advertisement/i.test(hint)) {
        image.remove();
        break;
      }
    }
  }

  try {
    const article = new Readability(document, { charThreshold: 200 }).parse();
    const text = normalize(article?.textContent ?? "");
    if (text.length >= 200) {
      return {
        title: article?.title?.trim() || fallbackTitle || url,
        text,
        ...articleImages(coverImage, article?.content, url),
        siteName: article?.siteName ?? undefined,
        byline: article?.byline ?? undefined,
        lang: article?.lang ?? undefined,
      };
    }
  } catch {
    // Fall through to the plain-text extractor.
  }

  // Last resort: strip non-content nodes and take the body text.
  const { document: fallback } = parseHTML(html);
  for (const node of fallback.querySelectorAll(
    "script, style, noscript, svg, iframe, nav, header, footer, aside, form",
  )) {
    node.remove();
  }
  return {
    title: fallbackTitle || url,
    text: normalize(fallback.body?.textContent ?? ""),
    ...articleImages(coverImage, fallback.body?.innerHTML, url),
  };
}

export async function extractWebPage(url: string, signal?: AbortSignal): Promise<ExtractResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`无效的 URL：${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`只支持 http/https URL：${url}`);
  }

  const response = await fetch(parsed.toString(), {
    method: "GET",
    redirect: "follow",
    signal: combineSignals(signal),
    headers: {
      "user-agent": USER_AGENT,
      accept: "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
  });
  if (!response.ok) throw new Error(`抓取失败：HTTP ${response.status} ${response.statusText}`);

  const contentType = response.headers.get("content-type") ?? "";
  const bytes = await readLimited(response);
  const text = decode(bytes, detectCharset(bytes, contentType));
  const finalUrl = response.url || parsed.toString();

  if (/text\/plain|application\/json/i.test(contentType)) {
    return {
      url: finalUrl,
      title: finalUrl,
      text: /application\/json/i.test(contentType) ? prettyJson(text) : normalize(text),
    };
  }
  if (contentType && !/html|xml/i.test(contentType)) {
    throw new Error(`不支持的内容类型：${contentType.split(";")[0]}`);
  }
  return { url: finalUrl, ...extractReadable(text, finalUrl) };
}

function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return normalize(raw);
  }
}
