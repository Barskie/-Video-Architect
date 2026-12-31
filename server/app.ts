import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  BlueprintDraftSchema,
  ExportFormatSchema,
  ProductionSettingsSchema, SettingsPatchSchema,
  ScriptSchema,
  SegmentDraftSchema,
  SegmentOperationSchema,
  VideoBlueprintSchema,
  VideoTaskSchema,
  buildBlueprint,
  exportBlueprint,
  segmentToDraft,
} from "../src/core";
import { BrollRequestSchema } from "./broll";
import { CLIP_SOURCES } from "./clips";
import { APP_NAME, APP_VERSION, agentGuide } from "./guide";
import { JobQueue } from "./jobs";
import { createMcpServer, renderView, summarize } from "./mcp";
import { MakeVideoSchema, RenderRequestSchema } from "./pipeline";
import { buildOpenApi } from "./openapi";
import { ArchitectService, ServiceError } from "./service";
import { uploadPage } from "./uploads";
import { VideoInputError, guessMime, parseVideoInput } from "./video";

export interface AppConfig {
  apiTokens: string[];
  corsOrigins: string[];
  publicUrl?: string;
  rateLimitPerMinute: number;
  aiRateLimitPerMinute: number;
  trustProxy: boolean;
  maxUploadMb: number;
  /**
   * Let HTTP/MCP callers use local file paths. Only for a server running on
   * your own computer — never enable on a public deployment.
   */
  allowLocalFiles: boolean;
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
    allowLocalFiles: process.env.ALLOW_LOCAL_FILES === "true",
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

/**
 * A server without API_TOKEN is open to anyone who can reach it, which is fine on your own computer
 * as long as websites in your browser can't reach it too. These two checks stop that:
 * - the Host header must be localhost, an IP address or APP_URL's host (blocks DNS rebinding), and
 * - browser requests from another origin are refused unless CORS_ORIGINS names that origin.
 * Returns an error message, or null when the request may proceed.
 */
export function openServerRefusal(
  req: { get(name: string): string | undefined },
  config: Pick<AppConfig, "apiTokens" | "corsOrigins" | "publicUrl">,
): string | null {
  if (config.apiTokens.length) return null;
  const host = (req.get("host") ?? "").toLowerCase();
  const hostname = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  const appHost = config.publicUrl ? new URL(config.publicUrl).host.toLowerCase() : undefined;
  if (hostname !== "localhost" && net.isIP(hostname) === 0 && host !== appHost) {
    return `This server has no API_TOKEN, so it only answers at localhost or an IP address. Set API_TOKEN (recommended) or APP_URL to use it at ${hostname || "this host"}.`;
  }
  const origin = req.get("origin");
  if (origin) {
    let originHost: string | undefined;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      originHost = undefined; // "null" and other opaque origins
    }
    if (originHost !== host && !config.corsOrigins.filter((o) => o !== "*").includes(origin)) {
      return "Cross-site requests are refused while the server has no API_TOKEN. Set API_TOKEN, or list this origin in CORS_ORIGINS.";
    }
  }
  return null;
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
    // "*" only applies once a token protects the server; an open server answers just the origins listed.
    if (config.corsOrigins.includes("*") && config.apiTokens.length) res.setHeader("Access-Control-Allow-Origin", "*");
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
    const refusal = openServerRefusal(req, config);
    if (refusal) return sendError(res, 403, "FORBIDDEN", refusal);
    if (config.apiTokens.length) {
      const header = req.get("authorization") ?? "";
      // Accept "Bearer <t>", a bare token in Authorization (some MCP hosts send it raw), or X-API-Key.
      // Chat apps that only take a URL can put the token in it: /mcp/k/<token> or ?key=<token>.
      const inPath = req.baseUrl === "/mcp" ? /^\/k\/([^/]+)/.exec(req.path)?.[1] : undefined;
      const token = /^bearer\s+/i.test(header)
        ? header.replace(/^bearer\s+/i, "").trim()
        : header.trim() || (req.get("x-api-key") ?? "") || (inPath ? decodeURIComponent(inPath) : "") || String(req.query.key ?? "");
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

  // Finished videos: unguessable capability URLs, so players, browsers and
  // bots can download them without sending the API token.
  app.get(
    "/renders/:file",
    route((req, res) => {
      const id = req.params.file.replace(/\.mp4$/, "");
      if (!JobQueue.isValidId(id)) return sendError(res, 404, "NOT_FOUND", "No such video.");
      const job = service.jobs.get(id);
      if (!job || job.status !== "done" || !job.result || !fs.existsSync(job.result.path)) {
        return sendError(res, 404, "NOT_FOUND", job ? `Render is ${job.status}.` : "No such video.");
      }
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
      if (req.query.download) res.setHeader("Content-Disposition", `attachment; filename="${id}.mp4"`);
      res.type("video/mp4");
      res.sendFile(path.resolve(job.result.path));
    }),
  );

  // Upload links: the page a chat assistant sends the user to. The unguessable
  // link is the credential (no API token), and it expires.
  app.get(
    "/upload/:id",
    route((req, res) => {
      const link = service.uploads.get(req.params.id);
      res.setHeader("Cache-Control", "no-store");
      if (!link) return res.status(404).type("text/plain").send("This upload link has expired or doesn't exist. Ask your assistant for a new one.");
      res.type("html").send(uploadPage(link, config.maxUploadMb));
    }),
  );
  app.post(
    "/upload/:id",
    route(async (req, res) => {
      const rl = generalLimiter.check(req.ip ?? "unknown");
      if (!rl.ok) return sendError(res, 429, "RATE_LIMITED", "Too many requests.");
      const link = service.uploads.get(req.params.id);
      if (!link) return sendError(res, 404, "NOT_FOUND", "Upload link expired or not found.");
      if (link.mediaIds.length >= 50) return sendError(res, 400, "INVALID_INPUT", "This link already has 50 files.");
      const maxBytes = config.maxUploadMb * 1024 * 1024;
      if (Number(req.get("content-length") || 0) > maxBytes) {
        return sendError(res, 413, "PAYLOAD_TOO_LARGE", `Files are limited to ${config.maxUploadMb}MB.`);
      }
      const name = String(req.query.name ?? "upload").slice(0, 200);
      const rec = await service.withMedia(() => service.media.addStream(name, req, maxBytes, req.get("content-type")));
      service.uploads.addMedia(link.id, rec.id);
      res.status(201).json(rec);
    }),
  );

  // ------------------------------------------------------------- MCP

  app.post(
    ["/mcp", "/mcp/k/:key"],
    route(async (req, res) => {
      if (isAnalyzeCall(req.body)) {
        const rl = aiLimiter.check(req.ip ?? "unknown");
        if (!rl.ok) {
          res.setHeader("Retry-After", String(rl.retryAfterSec));
          return sendError(res, 429, "RATE_LIMITED", "Too many analyze requests.");
        }
      }
      // Stateless: a fresh server + transport per request; state lives in the store.
      const server = createMcpServer(service, baseUrl(req), { allowLocalFiles: config.allowLocalFiles });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    }),
  );
  app.all(["/mcp", "/mcp/k/:key"], (_req, res) => {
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
    settings: SettingsPatchSchema.optional(),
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
    settings: SettingsPatchSchema.optional(),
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
      const body = VideoBody.extend({ mediaId: z.string().max(100).optional() }).parse(
        isUpload
          ? { ...q, settings: q.settings ? JSON.parse(q.settings) : undefined }
          : req.body,
      );
      let video;
      try {
        video = body.mediaId
          ? { kind: "media" as const, id: body.mediaId }
          : isUpload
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
      if (video.kind === "bytes" && (video as { data: Buffer }).data.length === 0) throw new ServiceError("Uploaded video is empty.", 400, "INVALID_VIDEO");
      const result = await service.analyzeVideo({ ...body, video });
      res.status(result.task === "plan_edit" ? 201 : 200).json(result);
    }),
  );

  // ---------------------------------------------------------- media

  // Upload: send the raw file as the body (any video/image/audio type) with ?name=file.mp4,
  // or JSON {url} / {base64, name}. Streams to disk, so large footage is fine.
  api.post(
    "/media",
    route(async (req, res) => {
      const maxBytes = config.maxUploadMb * 1024 * 1024;
      if (req.is("application/json")) {
        const body = z
          .object({ url: z.string().max(2000).optional(), base64: z.string().optional(), name: z.string().max(200).optional() })
          .parse(req.body);
        const rec = await service.withMedia(async () => {
          if (body.url) return service.media.addUrl(body.url, maxBytes);
          if (body.base64 && body.name) return service.media.addBuffer(body.name, Buffer.from(body.base64, "base64"));
          throw new ServiceError("Send {url} or {base64, name}, or upload the raw file with ?name=.", 400, "INVALID_INPUT");
        });
        return res.status(201).json(rec);
      }
      const name = String(req.query.name ?? req.get("x-filename") ?? "upload").slice(0, 200);
      const declared = Number(req.get("content-length") || 0);
      if (declared > maxBytes) return sendError(res, 413, "PAYLOAD_TOO_LARGE", `Uploads are limited to ${config.maxUploadMb}MB (MAX_UPLOAD_MB).`);
      const rec = await service.withMedia(() => service.media.addStream(name, req, maxBytes, req.get("content-type")));
      res.status(201).json(rec);
    }),
  );
  api.post("/uploads", (req, res) => {
    const body = z.object({ label: z.string().max(200).optional(), expiresInHours: z.number().min(1).max(168).optional() }).parse(req.body ?? {});
    const link = service.uploads.create(body.label, body.expiresInHours);
    res.status(201).json({ uploadId: link.id, url: `${baseUrl(req)}/upload/${link.id}`, expiresAt: link.expiresAt });
  });
  api.get(
    "/uploads/:id",
    route((req, res) => {
      const link = service.uploads.peek(req.params.id);
      if (!link) return sendError(res, 404, "NOT_FOUND", "Upload link not found.");
      res.json({ ...link, media: link.mediaIds.map((id) => service.media.get(id)).filter(Boolean) });
    }),
  );
  api.get("/media", (req, res) => {
    const kind = z.enum(["video", "image", "audio", "other"]).optional().parse(req.query.kind);
    res.json({ media: service.media.list(kind) });
  });
  api.get(
    "/media/:id",
    route((req, res) => {
      const rec = service.media.get(req.params.id);
      if (!rec) return sendError(res, 404, "NOT_FOUND", `Media ${req.params.id} not found`);
      res.json(rec);
    }),
  );
  api.get(
    "/media/:id/file",
    route((req, res) => {
      const rec = service.media.get(req.params.id);
      const file = service.media.filePath(req.params.id);
      if (!rec || !file || !fs.existsSync(file)) return sendError(res, 404, "NOT_FOUND", `Media ${req.params.id} not found`);
      // Only play known media types inline; anything else (SVG, HTML…) downloads and can't run scripts here.
      const inline = /^(video|audio)\/[\w.+-]+$|^image\/(png|jpeg|webp|gif)$/.test(rec.mimeType);
      res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
      if (!inline) res.setHeader("Content-Disposition", "attachment");
      res.type(inline ? rec.mimeType : "application/octet-stream");
      res.sendFile(path.resolve(file));
    }),
  );
  api.delete(
    "/media/:id",
    route((req, res) => {
      if (!service.media.delete(req.params.id)) return sendError(res, 404, "NOT_FOUND", `Media ${req.params.id} not found`);
      res.sendStatus(204);
    }),
  );

  // ------------------------------------------------------- rendering

  const waitParam = (v: unknown) => Math.min(290, Math.max(0, Number(v) || 0)) * 1000;
  const renderLimit = (req: Request, res: Response) => {
    const rl = aiLimiter.check(req.ip ?? "unknown");
    if (!rl.ok) {
      res.setHeader("Retry-After", String(rl.retryAfterSec));
      sendError(res, 429, "RATE_LIMITED", "Too many render requests.");
      return false;
    }
    return true;
  };

  api.post(
    "/blueprints/:id/render",
    route(async (req, res) => {
      if (!renderLimit(req, res)) return;
      const body = RenderRequestSchema.partial().extend({ waitSec: z.number().min(0).max(290).optional() }).parse(req.body ?? {});
      const { waitSec, ...opts } = body;
      const job = service.startRender(req.params.id, opts, { allowLocalFiles: config.allowLocalFiles });
      const view = await service.waitRender(job.id, waitParam(waitSec));
      res.status(view.status === "done" ? 201 : 202).json(renderView(view, baseUrl(req), config.allowLocalFiles));
    }),
  );

  api.post(
    "/videos/make",
    route(async (req, res) => {
      if (!renderLimit(req, res)) return;
      const body = MakeVideoSchema.partial().extend({ waitSec: z.number().min(0).max(290).optional() }).parse(req.body ?? {});
      const { waitSec, ...opts } = body;
      const job = service.startMake(opts, { allowLocalFiles: config.allowLocalFiles });
      const view = await service.waitRender(job.id, waitParam(waitSec));
      res.status(view.status === "done" ? 201 : 202).json(renderView(view, baseUrl(req), config.allowLocalFiles));
    }),
  );

  // ---- real clips: search, look, pull, and B-roll for a script or transcript
  api.post(
    "/clips/search",
    route(async (req, res) => {
      const body = z
        .object({
          query: z.string().min(1).max(200),
          sources: z.array(z.enum(CLIP_SOURCES)).optional(),
          kind: z.enum(["video", "image"]).optional(),
          orientation: z.enum(["landscape", "portrait", "square"]).optional(),
          rights: z.enum(["any", "reusable"]).optional(),
          limit: z.number().int().min(1).max(40).optional(),
        })
        .parse(req.body ?? {});
      res.json(await service.withMedia(() => service.clips.find(body, config.allowLocalFiles)));
    }),
  );
  const ClipBody = z.object({ clip: z.string().min(1).max(2000), startSec: z.number().nonnegative().optional(), durationSec: z.number().positive().max(600).optional() });
  api.post(
    "/clips/look",
    route(async (req, res) => {
      if (!renderLimit(req, res)) return;
      const { clip, ...opts } = ClipBody.extend({ frames: z.number().int().min(1).max(24).optional() }).parse(req.body ?? {});
      const r = await service.withMedia(() => service.clips.look({ ref: clip, ...opts }, config.allowLocalFiles));
      res.type("image/jpeg").send(r.image);
    }),
  );
  api.post(
    "/clips/pull",
    route(async (req, res) => {
      if (!renderLimit(req, res)) return;
      const { clip, ...opts } = ClipBody.parse(req.body ?? {});
      const rec = await service.withMedia(() => service.clips.pull({ ref: clip, ...opts }, config.allowLocalFiles));
      res.status(201).json({ ...rec, downloadUrl: `${baseUrl(req)}/api/v1/media/${rec.id}/file` });
    }),
  );
  api.post(
    "/broll",
    route(async (req, res) => {
      if (!renderLimit(req, res)) return;
      const { waitSec, ...body } = BrollRequestSchema.extend({ waitSec: z.number().min(0).max(290).optional() }).parse(req.body ?? {});
      const job = service.startBroll(body, { allowLocalFiles: config.allowLocalFiles });
      const view = await service.waitRender(job.id, waitParam(waitSec));
      res.status(view.status === "done" ? 201 : 202).json(renderView(view, baseUrl(req), config.allowLocalFiles));
    }),
  );

  api.get("/renders", (req, res) => {
    res.json({ renders: service.jobs.list(50).map((j) => renderView(j, baseUrl(req), config.allowLocalFiles)) });
  });

  api.get(
    "/renders/:id",
    route(async (req, res) => {
      const job = await service.waitRender(req.params.id, waitParam(req.query.waitSec));
      res.json(renderView(job, baseUrl(req), config.allowLocalFiles));
    }),
  );

  const DraftBody = z.object({
    title: z.string().min(1).max(200),
    overallTone: z.string().max(500).optional(),
    script: z.string().optional(),
    segments: z.array(SegmentDraftSchema).min(1).max(500),
    settings: SettingsPatchSchema.optional(),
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
      const body = z.object({ blueprint: z.unknown(), settings: SettingsPatchSchema.optional() }).parse(req.body);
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
        .object({ settings: SettingsPatchSchema, expectedRevision: z.number().int().positive().optional() })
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
          settings: SettingsPatchSchema.optional(),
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
      (["analyze_video", "make_video", "render_video", "look_at_clip", "pull_clip", "broll_for_script"].includes(String((m as { params?: { name?: string } }).params?.name)) ||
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
  app.get(/^(?!\/(api|mcp|renders|upload)\b).*/, (_req, res) => res.sendFile(path.join(dist, "index.html")));
}
