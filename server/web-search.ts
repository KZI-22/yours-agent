/**
 * Web search providers for the agent's `web_search` tool.
 *
 * Free, keyless backends rotate round-robin with fallback:
 *   bing      — parse cn.bing.com result HTML
 *   keenable  — public search endpoint (no key)
 *   firecrawl — public /v2/search endpoint (no key, lower rate limit)
 *
 * A keyed provider slot (Tavily) is tried first once TAVILY_API_KEY is set.
 */

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";
const DEFAULT_TIMEOUT_MS = 10_000;
const SNIPPET_MAX_CHARS = 400;

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
}

export interface SearchResponse {
  provider: string;
  results: SearchResult[];
}

export interface SearchOptions {
  maxResults?: number;
  signal?: AbortSignal;
  noRedirects?: boolean;
}

export interface SearchProvider {
  id: string;
  /** Keyed providers are only registered when their credential is configured. */
  keyed?: boolean;
  search(query: string, options: Required<Pick<SearchOptions, "maxResults">> & SearchOptions): Promise<SearchResult[]>;
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function request(
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
  noRedirects = false,
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("user-agent")) headers.set("user-agent", USER_AGENT);
  if (!headers.has("accept")) headers.set("accept", "*/*");
  const response = await fetch(url, {
    ...init,
    headers,
    signal: combineSignals(signal, DEFAULT_TIMEOUT_MS),
    redirect: noRedirects ? "error" : "follow",
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`);
  }
  return response;
}

function clip(text: string, max = SNIPPET_MAX_CHARS): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function stripTags(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  middot: "·",
  copy: "©",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g, (match, code: string) => {
    if (code.startsWith("#")) {
      const hex = code[1] === "x" || code[1] === "X";
      const value = Number.parseInt(hex ? code.slice(2) : code.slice(1), hex ? 16 : 10);
      return Number.isFinite(value) && value > 0 ? String.fromCodePoint(value) : match;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? match;
  });
}

/** Bing wraps result links as /ck/a?...&u=a1<base64url>. Unwrap those. */
export function resolveBingUrl(href: string): string {
  try {
    const parsed = new URL(href, "https://cn.bing.com");
    if (!/(^|\.)bing\.com$/i.test(parsed.hostname)) return parsed.toString();
    const encoded = parsed.searchParams.get("u");
    if (encoded?.startsWith("a1")) {
      const base64 = encoded.slice(2).replace(/-/g, "+").replace(/_/g, "/");
      const decoded = Buffer.from(base64, "base64").toString("utf8");
      if (/^https?:\/\//i.test(decoded)) return decoded;
    }
    return parsed.toString();
  } catch {
    return href;
  }
}

/* ------------------------------------------------------------------ */
/* Bing (HTML)                                                         */
/* ------------------------------------------------------------------ */

export function parseBingResults(html: string, limit = 5): SearchResult[] {
  // Split on the result container so nested markup cannot cut a block short.
  const blocks = html.split(/<li class="b_algo/).slice(1);
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    const titleMatch = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!titleMatch) continue;
    const url = resolveBingUrl(decodeEntities(titleMatch[1]));
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    const title = stripTags(titleMatch[2]);
    if (!title) continue;
    const snippetMatch = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    results.push({ title, url, snippet: snippetMatch ? clip(stripTags(snippetMatch[1])) : "" });
    seen.add(url);
    if (results.length >= limit) break;
  }
  return results;
}

const bingProvider: SearchProvider = {
  id: "bing",
  async search(query, { maxResults, signal, noRedirects }) {
    const params = new URLSearchParams({
      q: query,
      count: String(maxResults),
      setlang: "zh-Hans",
    });
    const response = await request(`https://cn.bing.com/search?${params}`, { method: "GET" }, signal, noRedirects);
    return parseBingResults(await response.text(), maxResults);
  },
};

/* ------------------------------------------------------------------ */
/* Keenable (public, keyless)                                          */
/* ------------------------------------------------------------------ */

const keenableProvider: SearchProvider = {
  id: "keenable",
  async search(query, { maxResults, signal, noRedirects }) {
    const response = await request(
      "https://api.keenable.ai/v1/search/public",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // The public endpoint asks callers to identify their app.
          "x-keenable-title": "Yours Personal Agent",
        },
        body: JSON.stringify({
          query,
          max_results: maxResults,
          snippet_max_length: SNIPPET_MAX_CHARS,
        }),
      },
      signal, noRedirects,
    );
    const payload = (await response.json()) as {
      results?: Array<{
        title?: string;
        url?: string;
        snippet?: string;
        description?: string;
        published_at?: string;
      }>;
    };
    return (payload.results ?? [])
      .filter((item) => Boolean(item.url))
      .slice(0, maxResults)
      .map((item) => ({
        title: item.title?.trim() || item.url!,
        url: item.url!,
        snippet: clip(item.snippet || item.description || ""),
        publishedAt: item.published_at,
      }));
  },
};

/* ------------------------------------------------------------------ */
/* Firecrawl (public, keyless)                                         */
/* ------------------------------------------------------------------ */

const firecrawlProvider: SearchProvider = {
  id: "firecrawl",
  async search(query, { maxResults, signal, noRedirects }) {
    const response = await request(
      "https://api.firecrawl.dev/v2/search",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query, limit: maxResults }),
      },
      signal, noRedirects,
    );
    const payload = (await response.json()) as {
      success?: boolean;
      data?: { web?: Array<{ title?: string; url?: string; description?: string }> };
    };
    if (!payload.success) throw new Error("Firecrawl returned success=false");
    return (payload.data?.web ?? [])
      .filter((item) => Boolean(item.url))
      .slice(0, maxResults)
      .map((item) => ({
        title: item.title?.trim() || item.url!,
        url: item.url!,
        snippet: clip(item.description ?? ""),
      }));
  },
};

/* ------------------------------------------------------------------ */
/* Tavily (keyed — slot to plug in a paid provider later)              */
/* ------------------------------------------------------------------ */

const tavilyProvider: SearchProvider = {
  id: "tavily",
  keyed: true,
  async search(query, { maxResults, signal, noRedirects }) {
    const apiKey = process.env.TAVILY_API_KEY;
    if (!apiKey) throw new Error("TAVILY_API_KEY is not configured");
    const response = await request(
      "https://api.tavily.com/search",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          query,
          max_results: maxResults,
          search_depth: "basic",
          include_answer: false,
        }),
      },
      signal, noRedirects,
    );
    const payload = (await response.json()) as {
      results?: Array<{ title?: string; url?: string; content?: string; published_date?: string }>;
    };
    return (payload.results ?? [])
      .filter((item) => Boolean(item.url))
      .slice(0, maxResults)
      .map((item) => ({
        title: item.title?.trim() || item.url!,
        url: item.url!,
        snippet: clip(item.content ?? ""),
        publishedAt: item.published_date,
      }));
  },
};

/* ------------------------------------------------------------------ */
/* Rotation                                                            */
/* ------------------------------------------------------------------ */

const FREE_PROVIDERS: SearchProvider[] = [bingProvider, keenableProvider, firecrawlProvider];
const PROVIDER_IDS = new Set([...FREE_PROVIDERS.map((p) => p.id), tavilyProvider.id]);

function configuredFreeProviders(): SearchProvider[] {
  const configured = (process.env.WEB_SEARCH_PROVIDERS ?? "")
    .split(",")
    .map((id) => id.trim().toLowerCase())
    .filter((id) => PROVIDER_IDS.has(id));
  if (configured.length === 0) return [...FREE_PROVIDERS];
  return FREE_PROVIDERS.filter((provider) => configured.includes(provider.id));
}

let cursor = 0;

function rotated<T>(items: T[]): T[] {
  if (items.length === 0) return [];
  const start = cursor % items.length;
  cursor = (cursor + 1) % Number.MAX_SAFE_INTEGER;
  return [...items.slice(start), ...items.slice(0, start)];
}

export async function searchWeb(query: string, options: SearchOptions = {}): Promise<SearchResponse> {
  const trimmed = query.trim();
  if (!trimmed) throw new Error("query 不能为空");
  const maxResults = Math.min(Math.max(options.maxResults ?? 5, 1), 10);

  const order = [
    ...(process.env.TAVILY_API_KEY ? [tavilyProvider] : []),
    ...rotated(configuredFreeProviders()),
  ];
  if (order.length === 0) throw new Error("没有可用的搜索后端");

  const failures: string[] = [];
  for (const provider of order) {
    try {
      const results = await provider.search(trimmed, { ...options, maxResults });
      if (results.length > 0) return { provider: provider.id, results };
      failures.push(`${provider.id}: empty result`);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      failures.push(`${provider.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`web_search 失败（${failures.join("; ")}）`);
}
