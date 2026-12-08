/**
 * MCP over stdio, for local clients (Claude Desktop, Claude Code, Cursor...).
 * stdout is reserved for the protocol — log to stderr only.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createService } from "./context";
import { createMcpServer } from "./mcp";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const service = createService(root);
const server = createMcpServer(service, process.env.APP_URL || "http://localhost:3000", { allowLocalFiles: true });
await server.connect(new StdioServerTransport());
console.error(`video-architect MCP (stdio) ready — AI planner: ${service.capabilities().aiPlanner?.model ?? "disabled"}`);
