/**
 * MCP over stdio, for local clients (Claude Code, Claude Desktop, Cursor,
 * OpenClaw, Grok CLI...). Local file paths are allowed here.
 * stdout is reserved for the protocol — log to stderr only.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createService } from "./context";
import { createMcpServer } from "./mcp";

export async function runStdioServer(root: string) {
  const service = createService(root);
  const server = createMcpServer(service, process.env.APP_URL || "http://localhost:3000", { allowLocalFiles: true });
  await server.connect(new StdioServerTransport());
  const caps = service.capabilities();
  console.error(
    `video-architect MCP (stdio) ready — AI: ${caps.aiPlanner?.model ?? "off (no GEMINI_API_KEY)"}, render: ${caps.rendering ? "ffmpeg " + caps.rendering.ffmpeg : "off (no ffmpeg)"}`,
  );
}
