import { appConfigFromEnv, attachFrontend, createApp } from "./app";
import { createService } from "./context";

/** Starts the web app + REST + remote MCP server. */
export async function startWebServer(root: string, opts: { port?: number; dev?: boolean } = {}) {
  const service = createService(root);
  const config = appConfigFromEnv();
  const app = createApp(service, config);
  const dev = opts.dev ?? process.env.NODE_ENV !== "production";
  await attachFrontend(app, root, dev);

  const port = opts.port ?? (Number(process.env.PORT) || 3000);
  const host = process.env.HOST || "0.0.0.0";
  return new Promise<void>((resolve) => {
    app.listen(port, host, () => {
      const caps = service.capabilities();
      console.log(`Video Architect ${dev ? "(dev)" : ""} on http://localhost:${port}`);
      console.log(`  REST  /api/v1   (OpenAPI: /api/v1/openapi.json)`);
      console.log(`  MCP   /mcp      (Streamable HTTP, stateless)`);
      console.log(`  Docs  /llms.txt`);
      console.log(`  AI: ${caps.aiPlanner ? caps.aiPlanner.model : "disabled (no GEMINI_API_KEY) — heuristic mode only"}`);
      console.log(`  Render: ${caps.rendering ? `ffmpeg ${caps.rendering.ffmpeg}` : "disabled (ffmpeg not found)"}`);
      console.log(`  Auth: ${config.apiTokens.length ? "bearer token required" : "OPEN — set API_TOKEN before exposing publicly"}`);
      resolve();
    });
  });
}
