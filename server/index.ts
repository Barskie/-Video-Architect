import path from "node:path";
import { fileURLToPath } from "node:url";
import { appConfigFromEnv, attachFrontend, createApp } from "./app";
import { createService } from "./context";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const service = createService(root);
const config = appConfigFromEnv();
const app = createApp(service, config);
const dev = process.env.NODE_ENV !== "production";
await attachFrontend(app, root, dev);

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || "0.0.0.0";
app.listen(port, host, () => {
  const caps = service.capabilities();
  console.log(`Video Architect ${dev ? "(dev)" : ""} on http://localhost:${port}`);
  console.log(`  REST  /api/v1   (OpenAPI: /api/v1/openapi.json)`);
  console.log(`  MCP   /mcp      (Streamable HTTP, stateless)`);
  console.log(`  Docs  /llms.txt`);
  console.log(`  AI planner: ${caps.aiPlanner ? caps.aiPlanner.model : "disabled (no GEMINI_API_KEY) — heuristic mode only"}`);
  console.log(`  Auth: ${config.apiTokens.length ? "bearer token required" : "OPEN — set API_TOKEN before exposing publicly"}`);
});
