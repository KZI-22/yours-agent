import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// Test-only stdio MCP server used by server/mcp-manager.test.ts.
const server = new McpServer({ name: "yours-fixture", version: "1.0.0" });

server.tool(
  "echo",
  "Echo the given text back.",
  { text: z.string().describe("Text to echo.") },
  async ({ text }) => ({
    content: [{ type: "text", text: `echo:${text}` }],
  }),
);

server.tool(
  "fail",
  "Always returns an error result.",
  {},
  async () => ({
    content: [{ type: "text", text: "fixture failure" }],
    isError: true,
  }),
);

await server.connect(new StdioServerTransport());
