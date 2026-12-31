import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, str } from "@earendil-works/pi-schema";
import { fetchPublicSource, publicHttpsUrl } from "./background/runner.js";
import { containsSecret } from "./memory.js";
import { containsSensitive } from "./sensitive.js";
import { formatSearchResults } from "./tools.js";
import { wrapUntrusted } from "./tool-harness.js";
import { extractReadable } from "./web-extract.js";
import { searchWeb } from "./web-search.js";

const searchParams = obj({ query: str({ maxLength: 160 }) });
const extractParams = obj({ url: str({ maxLength: 2048 }) });

/** Only a result returned in this review can become a network destination. */
export function afterthoughtWeb(signal: AbortSignal, search = searchWeb, read = fetchPublicSource) {
  const allowed = new Set<string>();
  const sources = new Set<string>();
  let searches = 0;
  let reads = 0;
  const webSearch: AgentTool<typeof searchParams> = {
    name: "web_search", label: "Search public sources", parameters: searchParams,
    description: "Search public sources with generic public keywords only. Never send private facts, quotes, identifiers, internal names, URLs or secrets. Up to three searches per review.",
    async execute(_id, { query }) {
      signal.throwIfAborted();
      if (++searches > 3) throw new Error("Search budget exhausted.");
      query = query.normalize("NFKC").trim();
      if (!query || containsSecret(query) || containsSensitive(query) || /[\r\n@/\\]|\b(?:\d{1,3}\.){3}\d{1,3}\b|\d{7,}/.test(query)) {
        throw new Error("Use only generic public search terms.");
      }
      const { provider, results } = await search(query, { maxResults: 5, signal, noRedirects: true });
      const usable = results.filter(({ url }) => {
        if (url.length > 2048 || containsSecret(url) || containsSensitive(url)) return false;
        try { publicHttpsUrl(url); } catch { return false; }
        allowed.add(url);
        return true;
      });
      return { content: [{ type: "text", text: formatSearchResults(query, provider, usable) }], details: {} };
    },
  };
  const webExtract: AgentTool<typeof extractParams> = {
    name: "web_extract", label: "Read public evidence", parameters: extractParams,
    description: "Read an exact public HTTPS result URL from this review's web_search. No redirects. Up to five reads per review.",
    async execute(_id, { url }) {
      signal.throwIfAborted();
      if (++reads > 5) throw new Error("Public read budget exhausted.");
      if (!allowed.has(url)) throw new Error("Choose a URL returned by web_search.");
      const raw = (await read(url, AbortSignal.any([signal, AbortSignal.timeout(10_000)]))).toString();
      const text = /<(html|body|article|p|div)\b/i.test(raw) ? extractReadable(raw, url).text : raw;
      if (!text.trim()) throw new Error("No readable evidence.");
      sources.add(url);
      return { content: [{ type: "text", text: wrapUntrusted("web_extract", text.slice(0, 12_000), { url }) }], details: {} };
    },
  };
  return { tools: [webSearch, webExtract] as const, sources };
}
