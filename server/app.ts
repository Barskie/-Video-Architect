import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  BlueprintDraftSchema,
  ExportFormatSchema,
  ProductionSettingsSchema,
  ScriptSchema,
  SegmentDraftSchema,
  SegmentOperationSchema,
  VideoBlueprintSchema,
  VideoTaskSchema,
  buildBlueprint,
  exportBlueprint,
  segmentToDraft,
} from "../src/core";
import { APP_NAME, APP_VERSION, agentGuide } from "./guide";
import { createMcpServer, summarize } from "./mcp";
import { buildOpenApi } from "./openapi";
import { ArchitectService, ServiceError } from "./service";
import { VideoInputError, guessMime, parseVideoInput } from "./video";

export interface AppConfig {
  apiTokens: string[];
  corsOrigins: string[];
  publicUrl?: string;
  rateLimitPerMinute: number;
  aiRateLimitPerMinute: number;
  trustProxy: boolean;
  maxUploadMb: number;
}

export function appConfigFromEnv(): AppConfig {
  const list = (v?: string) =>
    (v ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  return {
    apiTokens: list(process.env.API_TOKEN),
    corsOrigins: list(process.env.CORS_ORIGINS || "*"),
    publicUrl: process.env.APP_URL && process.env.APP_URL !== "MY_APP_URL" ? process.env.APP_URL.replace(/\/$/, "") : undefined,
    rateLimitPerMinute: Number(process.env.RATE_LIMIT_PER_MINUTE) || 300,
    aiRateLimitPerMinute: Number(process.env.AI_RATE_LIMIT_PER_MINUTE) || 20,
    trustProxy: process.env.TRUST_PROXY === "true",
    maxUploadMb: Number(process.env.MAX_UPLOAD_MB) || 200,
  };
}

// ------------------------------------------------------------ helpers

class RateLimiter {
  private hits = new Map<string, { count: number; reset: number }>();
  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
  ) {}
  check(key: string): { ok: boolean; retryAfterSec: number } {
    const now = Date.now();
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k);
    }
    const entry = this.hits.get(key);
    if (!entry || entry.reset <= now) {
      this.hits.set(key, { count: 1, reset: now + this.windowMs });
      return { ok: true, retryAfterSec: 0 };
    }
    entry.count++;
    return { ok: entry.count <= this.limit, retryAfterSec: Math.ceil((entry.reset - now) / 1000) };
  }
}

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

type Handler = (req: Request, res: Response) => unknown | Promise<unknown>;
const route =
  (fn: Handler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(fn(req, res)).catch(next);
  };

function sendError(res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>) {
  res.status(status).json({ error: { code, message, ...extra } });
}

// ----------------------------------------------------------------- app

export function createApp(service: ArchitectService, config: AppConfig) {
  const app = express();
  app.disable("x-powered-by");
  if (config.trustProxy) app.set("trust proxy", true);

  const baseUrl = (req: Request) => config.publicUrl ?? `${req.protocol}://${req.get("host")}`;
  const generalLimiter = new RateLimiter(config.rateLimitPerMinute);
  const aiLimiter = new RateLimiter(config.aiRateLimitPerMinute);

  // Security headers.
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    next();
  });

  // CORS for machine endpoints.
  const corsPaths = /^\/(api|mcp|llms|\.well-known|openapi)/;
  app.use((req, res, next) => {
    if (!corsPaths.test(req.path)) return next();
    const origin = req.get("origin");
    if (config.corsOrigins.includes("*")) res.setHeader("Access-Control-Allow-Origin", "*");
    else if (origin && config.corsOrigins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID");
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, Retry-After");
    if (req.method === "OPTIONS") return void res.sendStatus(204);
    next();
  });

  app.use(["/api", "/mcp"], express.json({ limit: "30mb" })); // room for small inline videoBase64 clips
  app.use(
    "/api/v1/videos",
    express.raw({ type: ["video/*", "application/octet-stream"], limit: `${config.maxUploadMb}mb` }),
  );

  // Auth + rate limiting for API and MCP (discovery docs stay public).
  const guard = (req: Request, res: Response, next: NextFunction) => {
    if (req.path === "/v1/openapi.json") return next();
    if (config.apiTokens.length) {
      const header = req.get("authorization") ?? "";
      // Accept "Bearer <t>", a bare token in Authorization (some MCP hosts send it raw), or X-API-Key.
      const token = /^bearer\s+/i.test(header) ? header.replace(/^bearer\s+/i, "").trim() : header.trim() || (req.get("x-api-key") ?? "");
      if (!token || !config.apiTokens.some((t) => safeEqual(t, token))) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="video-architect"');
        return sendError(res, 401, "UNAUTHORIZED", "Missing or invalid API token.");
      }
    }
    const rl = generalLimiter.check(req.ip ?? "unknown");
    if (!rl.ok) {
      res.setHeader("Retry-After", String(rl.retryAfterSec));
      return sendError(res, 429, "RATE_LIMITED", "Too many requests.");
    }
    next();
  };
  app.use(["/api", "/mcp"], guard);

  // ------------------------------------------------- discovery for bots

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", name: APP_NAME, version: APP_VERSION, ...service.capabilities() });
  });

  app.get(["/llms.txt", "/llms-full.txt"], (req, res) => {
    res.type("text/markdown").send(agentGuide(baseUrl(req)));
  });

  app.get(["/api/v1/openapi.json", "/openapi.json"], (req, res) => {
    res.json(buildOpenApi(baseUrl(req)));
  });

  app.get("/.well-known/mcp.json", (req, res) => {
    const url = baseUrl(req);
    res.json({
      name: "video-architect",
      title: APP_NAME,
      version: APP_VERSION,
      description: "Script → frame-accurate video production blueprints, NLE timelines and text-to-video job manifests.",
      transports: [{ type: "streamable-http", url: `${url}/mcp` }],
      authentication: config.apiTokens.length ? { type: "bearer" } : { type: "none" },
      documentation: `${url}/llms.txt`,
      openapi: `${url}/api/v1/openapi.json`,
    });
  });

  app.get("/robots.txt", (req, res) => {
    res.type("text/plain").send(`User-agent: *\nAllow: /\nAllow: /llms.txt\nAllow: /api/v1/openapi.json\n\n# Agents: see ${baseUrl(req)}/llms.txt\n`);
  });

  // ------------------------------------------------------------- MCP

  app.post(
    "/mcp",
    route(async (req, res) => {
      if (isAnalyzeCall(req.body)) {
        const rl = aiLimiter.check(req.ip ?? "unknown");
        if (!rl.ok) {
          res.setHeader("Retry-After", String(rl.retryAfterSec));
          return sendError(res, 429, "RATE_LIMITED", "Too many analyze requests.");
        }
      }
      // Stateless: a fresh server + transport per request; state lives in the store.
      const server = createMcpServer(service, baseUrl(req));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    }),
  );
  app.all("/mcp", (_req, res) => {
    res.setHeader("Allow", "POST, OPTIONS");
    res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. This server is stateless: use POST." }, id: null });
  });

  // ------------------------------------------------------------- REST

  const api = express.Router();

  api.get("/", (req, res) => {
    res.json({
      name: APP_NAME,
      version: APP_VERSION,
      ...service.capabilities(),
      defaultSettings: ProductionSettingsSchema.parse({}),
      mcp: `${baseUrl(req)}/mcp`,
      openapi: `${baseUrl(req)}/api/v1/openapi.json`,
    });
  });

  const AnalyzeBody = z.object({
    script: ScriptSchema,
    title: z.string().max(200).optional(),
    mode: z.enum(["auto", "ai", "heuristic"]).optional(),
    settings: ProductionSettingsSchema.partial().optional(),
    save: z.boolean().optional(),
  });
  api.post(
    "/blueprints/analyze",
    route(async (req, res) => {
      const body = AnalyzeBody.parse(req.body);
      if (body.mode !== "heuristic") {
        const rl = aiLimiter.check(req.ip ?? "unknown");
        if (!rl.ok) {
          res.setHeader("Retry-After", String(rl.retryAfterSec));
          return sendError(res, 429, "RATE_LIMITED", "Too many analyze requests.");
        }
      }
      res.status(201).json(await service.analyzeScript(body));
    }),
  );

  // Gemini video understanding. JSON body {videoUrl|videoBase64, task, ...}
  // or a raw video upload (Content-Type: video/*) with options in the query string.
  const VideoBody = z.object({
    task: VideoTaskSchema,
    videoUrl: z.string().max(2000).optional(),
    videoBase64: z.string().optional(),
    mimeType: z.string().optional(),
    name: z.string().max(200).optional(),
    title: z.string().max(200).optional(),
    instructions: z.string().max(4000).optional(),
    blueprintId: z.string().optional(),
    sampleFps: z.coerce.number().min(0.1).max(10).optional(),
    settings: ProductionSettingsSchema.partial().optional(),
  });
  api.post(
    "/videos/analyze",
    route(async (req, res) => {
      const rl = aiLimiter.check(req.ip ?? "unknown");
      if (!rl.ok) {
        res.setHeader("Retry-After", String(rl.retryAfterSec));
        return sendError(res, 429, "RATE_LIMITED", "Too many analyze requests.");
      }
      const isUpload = Buffer.isBuffer(req.body);
      const q = req.query as Record<string, string | undefined>;
      const body = VideoBody.parse(
        isUpload
          ? { ...q, settings: q.settings ? JSON.parse(q.settings) : undefined }
          : req.body,
      );
      let video;
      try {
        video = isUpload
          ? {
              kind: "bytes" as const,
              data: req.body as Buffer,
              mimeType: req.is("video/*") ? (req.get("content-type") ?? "video/mp4").split(";")[0] : guessMime(body.name ?? ""),
              name: body.name,
            }
          : parseVideoInput(body, { allowLocalFiles: false });
      } catch (err) {
        if (err instanceof VideoInputError) throw new ServiceError(err.message, 400, "INVALID_VIDEO");
        throw err;
      }
      if (video.kind === "bytes" && video.data.length === 0) throw new ServiceError("Uploaded video is empty.", 400, "INVALID_VIDEO");
      const result = await service.analyzeVideo({ ...body, video });
      res.status(result.task === "plan_edit" ? 201 : 200).json(result);
    }),
  );

  const DraftBody = z.object({
    title: z.string().min(1).max(200),
    overallTone: z.string().max(500).optional(),
    script: z.string().optional(),
    segments: z.array(SegmentDraftSchema).min(1).max(500),
    settings: ProductionSettingsSchema.partial().optional(),
  });
  api.post(
    "/blueprints",
    route((req, res) => {
      const { settings, script, ...draft } = DraftBody.parse(req.body);
      res.status(201).json(service.createFromDraft({ draft, settings, script }));
    }),
  );

  api.post(
    "/blueprints/import",
    route((req, res) => {
      const body = z.object({ blueprint: z.unknown(), settings: ProductionSettingsSchema.partial().optional() }).parse(req.body);
      res.status(201).json(service.importBlueprint(body.blueprint, body.settings));
    }),
  );

  api.get(
    "/blueprints",
    route((req, res) => {
      const limit = req.query.limit ? z.coerce.number().int().min(1).max(200).parse(req.query.limit) : undefined;
      res.json({ blueprints: service.list(limit) });
    }),
  );

  api.get(
    "/blueprints/:id",
    route((req, res) => {
      const bp = service.get(req.params.id);
      res.json(req.query.view === "summary" ? summarize(bp) : bp);
    }),
  );

  api.delete(
    "/blueprints/:id",
    route((req, res) => {
      service.delete(req.params.id);
      res.sendStatus(204);
    }),
  );

  api.post(
    "/blueprints/:id/operations",
    route((req, res) => {
      const body = z
        .object({ operations: z.array(SegmentOperationSchema).min(1).max(100), expectedRevision: z.number().int().positive().optional() })
        .parse(req.body);
      res.json(service.editSegments(req.params.id, body.operations, body.expectedRevision));
    }),
  );

  api.post(
    "/blueprints/:id/retime",
    route((req, res) => {
      const body = z
        .object({ settings: ProductionSettingsSchema.partial(), expectedRevision: z.number().int().positive().optional() })
        .parse(req.body);
      res.json(service.retime(req.params.id, body.settings, body.expectedRevision));
    }),
  );

  const ExportQuery = z.object({
    mediaPathPrefix: z.string().max(500).optional(),
    mediaExtension: z.string().regex(/^\.?[A-Za-z0-9]{1,8}$/).optional(),
    download: z.enum(["true", "false", "1", "0"]).optional(),
  });
  const sendExport = (res: Response, result: ReturnType<typeof exportBlueprint>, download: boolean) => {
    res.type(result.mimeType);
    res.setHeader("Content-Disposition", `${download ? "attachment" : "inline"}; filename="${result.filename}"`);
    res.send(result.content);
  };

  api.get(
    "/blueprints/:id/export/:format",
    route((req, res) => {
      const format = ExportFormatSchema.parse(req.params.format);
      const q = ExportQuery.parse(req.query);
      sendExport(res, service.export(req.params.id, format, q), q.download === "true" || q.download === "1");
    }),
  );

  // Stateless export for any blueprint/draft (UI and agents that keep their own state).
  api.post(
    "/export/:format",
    route((req, res) => {
      const format = ExportFormatSchema.parse(req.params.format);
      const body = z
        .object({
          blueprint: z.unknown(),
          settings: ProductionSettingsSchema.partial().optional(),
          mediaPathPrefix: z.string().max(500).optional(),
          mediaExtension: z.string().regex(/^\.?[A-Za-z0-9]{1,8}$/).optional(),
        })
        .parse(req.body);
      const v2 = VideoBlueprintSchema.safeParse(body.blueprint);
      const bp = v2.success
        ? buildBlueprint(
            { title: v2.data.title, overallTone: v2.data.overallTone, segments: v2.data.segments.map(segmentToDraft) },
            { ...v2.data.settings, ...body.settings },
            {
              source: v2.data.source,
              script: v2.data.script,
              id: v2.data.id,
              revision: v2.data.revision,
              createdAt: v2.data.createdAt,
              sourceMedia: v2.data.sourceMedia,
            },
          )
        : buildBlueprint(BlueprintDraftSchema.parse(body.blueprint), body.settings, { source: "import" });
      sendExport(res, exportBlueprint(bp, format, body), false);
    }),
  );

  app.use("/api/v1", api);
  app.use("/api", (_req, res) => sendError(res, 404, "NOT_FOUND", "Unknown API route. See /api/v1/openapi.json"));

  // Errors from API routes.
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err instanceof ServiceError) return sendError(res, err.status, err.code, err.message);
    if (err instanceof z.ZodError) {
      return sendError(res, 400, "INVALID_INPUT", err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "), {
        issues: err.issues,
      });
    }
    if ((err as { type?: string }).type === "entity.too.large") return sendError(res, 413, "PAYLOAD_TOO_LARGE", "Request body too large.");
    if ((err as { type?: string }).type === "entity.parse.failed") return sendError(res, 400, "INVALID_JSON", "Malformed JSON body.");
    console.error(`[${req.method} ${req.path}]`, err);
    sendError(res, 500, "INTERNAL", err instanceof Error ? err.message : "Internal error");
  });

  return app;
}

function isAnalyzeCall(body: unknown): boolean {
  const calls = Array.isArray(body) ? body : [body];
  return calls.some(
    (m) =>
      m &&
      typeof m === "object" &&
      (m as { method?: string }).method === "tools/call" &&
      ((m as { params?: { name?: string } }).params?.name === "analyze_video" ||
        ((m as { params?: { name?: string } }).params?.name === "analyze_script" &&
          (m as { params?: { arguments?: { mode?: string } } }).params?.arguments?.mode !== "heuristic")),
  );
}

/** Serves the SPA: Vite middleware in dev, built files in production. */
export async function attachFrontend(app: express.Express, root: string, dev: boolean) {
  if (dev) {
    const { createServer } = await import("vite");
    const vite = await createServer({ root, server: { middlewareMode: true }, appType: "spa" });
    app.use(vite.middlewares);
    return;
  }
  const dist = path.join(root, "dist");
  if (!fs.existsSync(dist)) {
    console.warn("dist/ not found — run `npm run build` to serve the web UI. API and MCP are still available.");
    return;
  }
  app.use(express.static(dist, { index: false, maxAge: "1h" }));
  app.get(/^(?!\/(api|mcp)\b).*/, (_req, res) => res.sendFile(path.join(dist, "index.html")));
}
