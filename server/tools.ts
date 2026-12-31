/**
 * Agent tools exposed by Yours.
 *
 * Web tools return page/result content from the open web, so every result is
 * wrapped in <untrusted_tool_result> tags. The harness (see tool-harness.ts)
 * truncates and persists long web_extract output. Local tools (read / write /
 * edit / bash) act on the workspace and can be disabled with
 * `YOURS_LOCAL_TOOLS=off`. The `memory` tool is independent of that switch: it
 * only touches the two files under MEMORY_DIR.
 *
 * MCP tools are declared as stubs by buildAgentTools(): their names and
 * descriptions are stable for the whole conversation, while the full parameter
 * schemas are fetched on demand through `tool_search`.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { int, obj, opt, str } from "@earendil-works/pi-schema";

import { bashTool } from "./bash-tool.js";
import { LOCAL_TOOLS_ENABLED, SKILLS_ENABLED } from "./env.js";
import { editTool, readTool, writeTool } from "./local-tools.js";
import { memoryTool } from "./memory.js";
import { dailyNoteTool, monthlyNoteTool, transcriptionTool } from "./recall-tools.js";
import { railTicketsTool } from "./rail-tool.js";
import { reactTool } from "./reaction.js";
import { buildMcpAgentTool } from "./mcp/adapter.js";
import { mcpManager, type McpManager } from "./mcp/manager.js";
import { createToolSearchTool } from "./mcp/meta-tools.js";
import { skillViewTool } from "./skills.js";
import { wrapUntrusted, type WebExtractDetails } from "./tool-harness.js";
import { extractWebPage } from "./web-extract.js";
import { searchWeb, type SearchResult } from "./web-search.js";

const webSearchParameters = obj({
  query: str({
    description: "Search query. Use this for fresh information beyond the model's training cutoff.",
  }),
  max_results: opt(
    int({
      minimum: 1,
      maximum: 10,
      description: "Number of results to return. Defaults to 5.",
    }),
  ),
});

export function formatSearchResults(
  query: string,
  provider: string,
  results: SearchResult[],
): string {
  const body = results
    .map((result, index) => {
      const lines = [`${index + 1}. ${result.title}`, `   URL: ${result.url}`];
      if (result.publishedAt) lines.push(`   Date: ${result.publishedAt}`);
      if (result.snippet) lines.push(`   Summary: ${result.snippet}`);
      return lines.join("\n");
    })
    .join("\n\n");
  return wrapUntrusted("web_search", body, { query, provider });
}

export const webSearchTool: AgentTool<typeof webSearchParameters> = {
  name: "web_search",
  label: "Web Search",
  description:
    "Search the web and return titles, URLs and snippets. Use it whenever the answer may depend on recent information, then call web_extract on the most relevant URL to read the full page.",
  parameters: webSearchParameters,
  execute: async (_toolCallId, params, signal) => {
    const { provider, results } = await searchWeb(params.query, {
      maxResults: params.max_results,
      signal,
    });
    return {
      content: [{ type: "text", text: formatSearchResults(params.query, provider, results) }],
      details: { provider, results },
    };
  },
};

const webExtractParameters = obj({
  url: str({ description: "Absolute http(s) URL of the page to read." }),
});

export function formatExtractContent(details: WebExtractDetails): string {
  const header = [`Title: ${details.title}`, `URL: ${details.url}`].join("\n");
  return wrapUntrusted("web_extract", `${header}\n\n${details.text}`, { url: details.url });
}

export const webExtractTool: AgentTool<typeof webExtractParameters> = {
  name: "web_extract",
  label: "Web Extract",
  description:
    "Fetch a web page and return its readable body text. Use it after web_search to read a specific result in full. Very long pages are truncated; the full text is saved locally.",
  parameters: webExtractParameters,
  execute: async (_toolCallId, params, signal) => {
    const page = await extractWebPage(params.url, signal);
    if (!page.text.trim()) throw new Error(`未能从页面提取正文：${params.url}`);
    return {
      content: [{ type: "text", text: formatExtractContent(page) }],
      details: page,
    };
  },
};

export const BASE_TOOLS: AgentTool<any>[] = [
  webSearchTool,
  webExtractTool,
  // Read-only 12306 availability. It is independent of the workspace tools,
  // so it stays available when YOURS_LOCAL_TOOLS=off.
  railTicketsTool,
  // Always available, even with YOURS_LOCAL_TOOLS=off: long-term memory is
  // injected every turn, so the model must be able to maintain it.
  memoryTool,
  monthlyNoteTool,
  dailyNoteTool,
  transcriptionTool,
  // A chat affordance rather than a workspace tool: available regardless of
  // YOURS_LOCAL_TOOLS, and its calls are surfaced as a message reaction instead
  // of a tool-call record.
  reactTool,
  // Declared even when no skill is installed, so adding the first skill does
  // not change the tool surface (and the provider prompt-cache prefix).
  ...(SKILLS_ENABLED ? [skillViewTool] : []),
  ...(LOCAL_TOOLS_ENABLED ? [readTool, writeTool, editTool, bashTool] : []),
];

/**
 * Snapshot the tool surface for one agent run.
 *
 * MCP stubs are never added or removed mid-conversation: the full set is
 * resolved before the first request, and `tool_search` only returns schemas as
 * tool results. That keeps the provider's prompt-cache prefix stable.
 */
export function buildAgentTools(manager: McpManager = mcpManager): AgentTool<any>[] {
  const mcpTools = manager.toolInfosList().map((info) => buildMcpAgentTool(info, manager));
  if (mcpTools.length === 0) return [...BASE_TOOLS];
  return [...BASE_TOOLS, createToolSearchTool(manager), ...mcpTools];
}
