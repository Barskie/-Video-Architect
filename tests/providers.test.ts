import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp, type AppConfig } from "../server/app";
import { findFfmpeg } from "../server/ffmpeg";
import type { Planner } from "../server/gemini";
import { configuredGenerators, findOutputUrl, pickGenerator, type MediaGenerator } from "../server/generators";
import { JobQueue } from "../server/jobs";
import { MediaStore } from "../server/media";
import { createOpenRouterPlan, createPlanner, extractJson, openAiConfigFromEnv, openRouterConfigFromEnv, toJsonSchema } from "../server/openrouter";
import { anthropicConfigFromEnv, createAnthropicPlan, toStrictJsonSchema, type AnthropicLike } from "../server/anthropic";
import { ArchitectService } from "../server/service";
import { BlueprintStore } from "../server/store";
import { SCRIPT_SCHEMA } from "../server/gemini";
import { ProductionSettingsSchema } from "../src/core";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "va-providers-"));
const noPlanner: Planner = { available: false, model: "none", plan: async () => ({ title: "", overallTone: "", segments: [] }) };

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

/** A fetch stand-in: routes by URL prefix, records every call. */
function fakeFetch(routes: [prefix: string, reply: (call: Call, n: number) => Response | Promise<Response>][]) {
  const calls: Call[] = [];
  const counts = new Map<string, number>();
  const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    const call: Call = { url, method: init.method ?? "GET", headers, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const route = routes.find(([p]) => url.startsWith(p));
    if (!route) return new Response("no route", { status: 404 });
    const n = (counts.get(route[0]) ?? 0) + 1;
    counts.set(route[0], n);
    return route[1](call, n);
  }) as typeof fetch;
  return { f, calls };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const bytes = (type: string) => new Response(Buffer.from("fake-media-bytes"), { status: 200, headers: { "content-type": type } });

describe("B-roll generators", () => {
  it("fal.ai: queue submit → poll → result → download, with Veo-style duration", async () => {
    const { f, calls } = fakeFetch([
      ["https://queue.fal.run/fal-ai/veo3.1/fast/requests/r1/status", (_c, n) => json({ status: n < 2 ? "IN_PROGRESS" : "COMPLETED" })],
      ["https://queue.fal.run/fal-ai/veo3.1/fast/requests/r1", () => json({ video: { url: "https://v3.fal.media/files/out.mp4" } })],
      [
        "https://queue.fal.run/fal-ai/veo3.1/fast",
        () => json({ request_id: "r1", status_url: "https://queue.fal.run/fal-ai/veo3.1/fast/requests/r1/status", response_url: "https://queue.fal.run/fal-ai/veo3.1/fast/requests/r1" }),
      ],
      ["https://v3.fal.media/", () => bytes("video/mp4")],
    ]);
    const [gen] = configuredGenerators(noPlanner, { FAL_KEY: "k1" }, { fetch: f, pollMs: 1 });
    expect(gen.id).toBe("fal");
    const out = await gen.generate({ prompt: "neon city", kind: "video", aspectRatio: "9:16", durationSec: 3.2, outputBase: path.join(tmp, "fal1") });
    expect(out.path).toBe(path.join(tmp, "fal1.mp4"));
    expect(fs.readFileSync(out.path, "utf8")).toBe("fake-media-bytes");
    const submit = calls[0];
    expect(submit.method).toBe("POST");
    expect(submit.headers.authorization).toBe("Key k1");
    expect(submit.body).toMatchObject({ prompt: "neon city", aspect_ratio: "9:16", duration: "4s", generate_audio: false });
    // The download never carries the key.
    expect(calls.at(-1)!.headers.authorization).toBeUndefined();
  });

  it("fal.ai: images, custom model and extra params", async () => {
    const { f, calls } = fakeFetch([
      ["https://queue.fal.run/x/y/requests/r2/status", () => json({ status: "COMPLETED" })],
      ["https://queue.fal.run/x/y/requests/r2", () => json({ images: [{ url: "https://cdn.test/a.webp" }] })],
      ["https://queue.fal.run/x/y", () => json({ request_id: "r2", status_url: "https://queue.fal.run/x/y/requests/r2/status", response_url: "https://queue.fal.run/x/y/requests/r2" })],
      ["https://cdn.test/", () => bytes("image/webp")],
    ]);
    const gen = configuredGenerators(noPlanner, { FAL_KEY: "k" }, { fetch: f, pollMs: 1 })[0];
    const out = await gen.generate({ prompt: "p", kind: "image", aspectRatio: "16:9", durationSec: 3, model: "x/y", params: { seed: 7 }, outputBase: path.join(tmp, "fal2") });
    expect(out.path.endsWith(".webp")).toBe(true);
    expect(out.model).toBe("x/y");
    expect(calls[0].body).toEqual({ prompt: "p", aspect_ratio: "16:9", seed: 7 });
  });

  it("fal.ai: a failed job becomes a GenError", async () => {
    const { f } = fakeFetch([
      ["https://queue.fal.run/m/requests/r3/status", () => json({ status: "FAILED", error: "content policy" })],
      ["https://queue.fal.run/m", () => json({ request_id: "r3", status_url: "https://queue.fal.run/m/requests/r3/status", response_url: "https://queue.fal.run/m/requests/r3" })],
    ]);
    const gen = configuredGenerators(noPlanner, { FAL_KEY: "k" }, { fetch: f, pollMs: 1 })[0];
    await expect(gen.generate({ prompt: "p", kind: "video", aspectRatio: "9:16", durationSec: 3, model: "m", outputBase: path.join(tmp, "x") })).rejects.toThrow(/content policy/);
  });

  it("Higgsfield: Key id:secret auth, Kling duration/sound, status polling", async () => {
    const { f, calls } = fakeFetch([
      ["https://api.higgsfield.ai/requests/h1/status", (_c, n) => json(n < 2 ? { status: "queued" } : { status: "completed", video: { url: "https://cdn.hf.test/v.mp4" } })],
      ["https://api.higgsfield.ai/kling-video/", () => json({ status: "queued", request_id: "h1", status_url: "https://api.higgsfield.ai/requests/h1/status" })],
      ["https://cdn.hf.test/", () => bytes("video/mp4")],
    ]);
    const gens = configuredGenerators(noPlanner, { HF_API_KEY_ID: "id", HF_API_KEY_SECRET: "sec" }, { fetch: f, pollMs: 1 });
    const gen = pickGenerator(gens, "higgsfield", "video");
    const out = await gen.generate({ prompt: "p", kind: "video", aspectRatio: "9:16", durationSec: 2.4, outputBase: path.join(tmp, "hf") });
    expect(out.provider).toBe("higgsfield");
    expect(calls[0].url).toBe("https://api.higgsfield.ai/kling-video/v3.0/pro/text-to-video");
    expect(calls[0].headers.authorization).toBe("Key id:sec");
    expect(calls[0].headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[0].body).toEqual({ prompt: "p", aspect_ratio: "9:16", duration: 3, sound: "off" });
  });

  it("Higgsfield: moderation rejections are reported", async () => {
    const { f } = fakeFetch([
      ["https://api.higgsfield.ai/requests/h2/status", () => json({ status: "nsfw" })],
      ["https://api.higgsfield.ai/", () => json({ request_id: "h2" })],
    ]);
    const gen = configuredGenerators(noPlanner, { HF_CREDENTIALS: "a:b" }, { fetch: f, pollMs: 1 })[0];
    await expect(gen.generate({ prompt: "p", kind: "image", aspectRatio: "9:16", durationSec: 3, outputBase: path.join(tmp, "x") })).rejects.toThrow(/moderation/);
  });

  it("OpenRouter: video jobs poll and download with auth; images are synchronous", async () => {
    const { f, calls } = fakeFetch([
      ["https://openrouter.ai/api/v1/videos/j1/content", () => bytes("video/mp4")],
      ["https://openrouter.ai/api/v1/videos/j1", (_c, n) => json(n < 2 ? { status: "in_progress" } : { status: "completed", unsigned_urls: ["https://openrouter.ai/api/v1/videos/j1/content?index=0"] })],
      ["https://openrouter.ai/api/v1/videos", () => json({ id: "j1", status: "pending", polling_url: "https://openrouter.ai/api/v1/videos/j1" })],
      ["https://openrouter.ai/api/v1/images", () => json({ data: [{ b64_json: Buffer.from("png-bytes").toString("base64") }] })],
    ]);
    const gen = configuredGenerators(noPlanner, { OPENROUTER_API_KEY: "or" }, { fetch: f, pollMs: 1 })[0];
    const v = await gen.generate({ prompt: "p", kind: "video", aspectRatio: "16:9", durationSec: 5, outputBase: path.join(tmp, "or1") });
    expect(fs.readFileSync(v.path, "utf8")).toBe("fake-media-bytes");
    expect(calls[0].body).toMatchObject({ model: "google/veo-3.1-lite", duration: 6, aspect_ratio: "16:9", generate_audio: false });
    expect(calls.at(-1)!.headers.authorization).toBe("Bearer or");
    const img = await gen.generate({ prompt: "p", kind: "image", aspectRatio: "9:16", durationSec: 3, outputBase: path.join(tmp, "or2") });
    expect(fs.readFileSync(img.path, "utf8")).toBe("png-bytes");
    expect(img.path.endsWith(".png")).toBe(true);
  });

  it("picks providers: explicit, auto order, BROLL_PROVIDER, and clear errors", () => {
    const veoPlanner: Planner = { ...noPlanner, available: true, veoModel: "veo-x", generateClip: async () => {} };
    const env = { FAL_KEY: "a", OPENROUTER_API_KEY: "b" };
    expect(configuredGenerators(veoPlanner, env).map((g) => g.id)).toEqual(["veo", "fal", "openrouter"]);
    expect(configuredGenerators(veoPlanner, { ...env, BROLL_PROVIDER: "openrouter" })[0].id).toBe("openrouter");
    const gens = configuredGenerators(veoPlanner, env);
    expect(pickGenerator(gens, "auto", "video").id).toBe("veo");
    expect(pickGenerator(gens, "auto", "image").id).toBe("fal");
    expect(() => pickGenerator(gens, "higgsfield", "video")).toThrow(/HF_API_KEY_ID/);
    expect(() => pickGenerator(gens, "veo", "image")).toThrow(/can't make images/);
    expect(() => pickGenerator([], "auto", "video")).toThrow(/No video generator configured/);
    expect(configuredGenerators(noPlanner, { FAL_KEY: "MY_FAL_KEY" })).toEqual([]);
  });

  it("finds output URLs in common response shapes", () => {
    expect(findOutputUrl({ video: { url: "https://a/v.mp4" } }, "video")).toBe("https://a/v.mp4");
    expect(findOutputUrl({ images: [{ url: "https://a/i.png" }] }, "image")).toBe("https://a/i.png");
    expect(findOutputUrl({ data: [{ url: "https://a/d.png" }] }, "image")).toBe("https://a/d.png");
    expect(findOutputUrl({ nothing: true }, "video")).toBeUndefined();
  });
});

describe("OpenRouter planner", () => {
  const settings = ProductionSettingsSchema.parse({});

  it("converts the schema, parses fenced JSON, validates the draft", async () => {
    const schema = toJsonSchema(SCRIPT_SCHEMA) as { type: string; properties: { segments: { items: { type: string } } } };
    expect(schema.type).toBe("object");
    expect(schema.properties.segments.items.type).toBe("object");
    expect(extractJson('Sure!\n```json\n{"a":1}\n```')).toEqual({ a: 1 });

    const draft = { title: "T", overallTone: "bold", segments: [{ segment: "Hello there.", visualConcept: "wave" }] };
    const { f, calls } = fakeFetch([
      ["https://openrouter.ai/api/v1/chat/completions", () => json({ choices: [{ message: { content: "```json\n" + JSON.stringify(draft) + "\n```" } }] })],
    ]);
    const plan = createOpenRouterPlan(openRouterConfigFromEnv({ OPENROUTER_API_KEY: "k", OPENROUTER_MODEL: "x-ai/some-model" }), f);
    const out = await plan("Hello there.", settings);
    expect(out.segments[0].segment).toBe("Hello there.");
    expect(calls[0].body).toMatchObject({ model: "x-ai/some-model", response_format: { type: "json_schema" } });
    expect(calls[0].headers.authorization).toBe("Bearer k");
  });

  it("retries bad output, then gives up with a clear error", async () => {
    const { f, calls } = fakeFetch([["https://openrouter.ai/", () => json({ choices: [{ message: { content: "{\"title\":1}" } }] })]]);
    const plan = createOpenRouterPlan({ ...openRouterConfigFromEnv({ OPENROUTER_API_KEY: "k" }), maxAttempts: 2 }, f);
    await expect(plan("x", settings)).rejects.toThrow(/validation/);
    expect(calls.length).toBe(2);
  });

  it("plans scripts without Gemini, and doesn't offer Gemini-only features", async () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    try {
      const draft = { title: "T", overallTone: "x", segments: [{ segment: "One line." }] };
      const { f } = fakeFetch([["https://openrouter.ai/", () => json({ choices: [{ message: { content: JSON.stringify(draft) } }] })]]);
      const planner = createPlanner({ OPENROUTER_API_KEY: "k" }, f);
      expect(planner.available).toBe(true);
      expect(planner.provider).toBe("openrouter");
      expect(planner.watch).toBeUndefined();
      expect(planner.speak).toBeUndefined();
      const svc = new ArchitectService(new BlueprintStore(null), planner);
      const bp = await svc.analyzeScript({ script: "One line.", mode: "ai" });
      expect(bp.source).toBe("openrouter");
      const caps = svc.capabilities();
      expect(caps.aiPlanner).toEqual({ provider: "openrouter", model: "openrouter/auto" });
      expect(caps.videoUnderstanding).toBeNull();
      expect(createPlanner({}, f).available).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("Claude and OpenAI planners", () => {
  const settings = ProductionSettingsSchema.parse({});
  const draft = { title: "T", overallTone: "calm", segments: [{ segment: "Hello there.", visualConcept: "wave" }] };

  function fakeClaude(replies: Array<Partial<{ stop_reason: string; text: string; category: string }>>) {
    const bodies: Record<string, unknown>[] = [];
    let i = 0;
    const client: AnthropicLike = {
      beta: {
        messages: {
          create: (async (body: Record<string, unknown>) => {
            bodies.push(body);
            const r = replies[Math.min(i++, replies.length - 1)];
            return {
              stop_reason: r.stop_reason ?? "end_turn",
              stop_details: r.category ? { type: "refusal", category: r.category } : null,
              content: r.text === undefined ? [] : [{ type: "text", text: r.text }],
            };
          }) as never,
        },
      },
    };
    return { client, bodies };
  }

  it("Claude: strict JSON schema, fallbacks on, validated draft", async () => {
    const { client, bodies } = fakeClaude([{ text: JSON.stringify(draft) }]);
    const cfg = anthropicConfigFromEnv({ ANTHROPIC_API_KEY: "k" });
    expect(cfg.model).toBe("claude-opus-5-5");
    const out = await createAnthropicPlan(cfg, client)("Hello there.", settings);
    expect(out.segments[0].segment).toBe("Hello there.");
    const body = bodies[0] as { model: string; fallbacks: string; betas: string[]; output_config: { effort: string; format: { type: string; schema: Record<string, unknown> } } };
    expect(body.model).toBe("claude-opus-5-5");
    expect(body.fallbacks).toBe("default");
    expect(body.betas).toContain("server-side-fallback-2026-07-01");
    expect(body.output_config.effort).toBe("medium");
    expect(body.output_config.format.type).toBe("json_schema");
    const schema = toStrictJsonSchema(SCRIPT_SCHEMA) as { additionalProperties: boolean; properties: { segments: { items: { additionalProperties: boolean; type: string } } } };
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.segments.items).toMatchObject({ type: "object", additionalProperties: false });
  });

  it("Claude: retries bad output once, reports a refusal without retrying", async () => {
    const bad = fakeClaude([{ text: "{\"title\":1}" }, { text: JSON.stringify(draft) }]);
    await expect(createAnthropicPlan(anthropicConfigFromEnv({ ANTHROPIC_API_KEY: "k" }), bad.client)("x", settings)).resolves.toMatchObject({ title: "T" });
    expect(bad.bodies.length).toBe(2);
    const no = fakeClaude([{ stop_reason: "refusal", category: "cyber" }]);
    await expect(createAnthropicPlan(anthropicConfigFromEnv({ ANTHROPIC_API_KEY: "k" }), no.client)("x", settings)).rejects.toThrow(/declined.*cyber/);
    expect(no.bodies.length).toBe(1);
  });

  it("OpenAI: Chat Completions at api.openai.com, no temperature", async () => {
    const { f, calls } = fakeFetch([["https://api.openai.com/v1/chat/completions", () => json({ choices: [{ message: { content: JSON.stringify(draft) } }] })]]);
    const cfg = openAiConfigFromEnv({ OPENAI_API_KEY: "sk-test" });
    expect(cfg.model).toBe("gpt-6.2-sol");
    const out = await createOpenRouterPlan(cfg, f)("Hello there.", settings);
    expect(out.title).toBe("T");
    expect(calls[0].headers.authorization).toBe("Bearer sk-test");
    expect(calls[0].body).toMatchObject({ model: "gpt-6.2-sol", response_format: { type: "json_schema" } });
    expect((calls[0].body as Record<string, unknown>).temperature).toBeUndefined();
  });

  it("picks the planner from the keys that are set, PLANNER first", () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    try {
      expect(createPlanner({ ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" }).provider).toBe("anthropic");
      expect(createPlanner({ ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o", PLANNER: "openai" }).provider).toBe("openai");
      expect(createPlanner({ OPENAI_API_KEY: "o", OPENROUTER_API_KEY: "r" }).provider).toBe("openai");
      expect(createPlanner({ OPENROUTER_API_KEY: "r", PLANNER: "anthropic" }).provider).toBe("openrouter"); // no Claude key: next available
      const claude = createPlanner({ ANTHROPIC_API_KEY: "a" });
      expect(claude.model).toBe("claude-opus-5-5");
      expect(claude.watch).toBeUndefined();
      expect(createPlanner({ ANTHROPIC_API_KEY: "MY_ANTHROPIC_API_KEY" }).available).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("remote access for chat apps", () => {
  let server: Server;
  let base: string;
  let service: ArchitectService;
  const config: AppConfig = {
    apiTokens: ["s3cret"],
    corsOrigins: ["*"],
    rateLimitPerMinute: 1000,
    aiRateLimitPerMinute: 1000,
    trustProxy: false,
    maxUploadMb: 5,
    allowLocalFiles: false,
  };

  beforeAll(async () => {
    const root = fs.mkdtempSync(path.join(tmp, "app-"));
    service = new ArchitectService(new BlueprintStore(null), noPlanner, {
      media: new MediaStore(path.join(root, "media")),
      jobs: new JobQueue(path.join(root, "renders")),
    });
    server = createApp(service, config).listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  const connect = async (url: string, headers?: Record<string, string>) => {
    const client = new Client({ name: "chat", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), headers ? { requestInit: { headers } } : undefined));
    return client;
  };

  it("accepts the API token in the connector URL", async () => {
    const viaPath = await connect(`${base}/mcp/k/s3cret`);
    expect((await viaPath.listTools()).tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["make_video", "create_upload_link", "get_upload", "broll_jobs", "attach_media"]),
    );
    await viaPath.close();
    const viaQuery = await connect(`${base}/mcp?key=s3cret`);
    await viaQuery.close();
    await expect(connect(`${base}/mcp/k/wrong`)).rejects.toThrow();
    expect((await fetch(`${base}/mcp`, { method: "POST", body: "{}" })).status).toBe(401);
  });

  it("upload links: the assistant makes one, the user uploads, the assistant reads the ids", async () => {
    const client = await connect(`${base}/mcp/k/s3cret`);
    const made = (await client.callTool({ name: "create_upload_link", arguments: { label: "Your footage" } })).structuredContent as {
      uploadId: string;
      url: string;
    };
    expect(made.url).toMatch(/\/upload\/upl_[a-f0-9]{32}$/);
    const local = made.url.replace(/^https?:\/\/[^/]+/, base);

    const page = await fetch(local);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Your footage");

    // The user's browser: no API token needed, the link is the credential.
    const up = await fetch(`${local}?name=clip.png`, { method: "POST", headers: { "content-type": "image/png" }, body: Buffer.from("not-really-a-png") });
    expect(up.status).toBe(201);
    const rec = await up.json();
    expect(rec.id).toMatch(/^med_/);

    const got = (await client.callTool({ name: "get_upload", arguments: { uploadId: made.uploadId } })).structuredContent as { media: { id: string }[] };
    expect(got.media.map((m) => m.id)).toEqual([rec.id]);

    expect((await fetch(`${base}/upload/upl_${"0".repeat(32)}`)).status).toBe(404);
    expect((await fetch(`${base}/upload/../../etc`)).status).toBe(404);

    const rest = await fetch(`${base}/api/v1/uploads`, { method: "POST", headers: { authorization: "Bearer s3cret", "content-type": "application/json" }, body: "{}" });
    expect(rest.status).toBe(201);
    expect((await rest.json()).url).toContain("/upload/upl_");
    await client.close();
  });

  it("broll_jobs lists empty shots with prompts; attach_media fills them from URLs and ids", async () => {
    const client = await connect(`${base}/mcp/k/s3cret`);
    const bp = service.createFromDraft({ draft: { title: "B", segments: [{ segment: "A city." }, { segment: "Rain." }] }, settings: { aspectRatio: "9:16" } });
    const jobs = (await client.callTool({ name: "broll_jobs", arguments: { blueprintId: bp.id } })).structuredContent as {
      shots: { segmentId: string; prompt: string }[];
      aspectRatio: string;
    };
    expect(jobs.aspectRatio).toBe("9:16");
    expect(jobs.shots).toHaveLength(2);
    expect(jobs.shots[0].prompt.length).toBeGreaterThan(5);

    const rec = await service.media.addBuffer("still.png", Buffer.from("x"));
    const attached = (await client.callTool({
      name: "attach_media",
      arguments: { blueprintId: bp.id, items: [{ segmentId: bp.segments[0].id, media: rec.id }] },
    })).structuredContent as { attached: unknown[]; shotsStillWithoutMedia: string[] };
    expect(attached.attached).toHaveLength(1);
    expect(attached.shotsStillWithoutMedia).toEqual([bp.segments[1].id]);
    expect(service.get(bp.id).segments[0].media).toBe(rec.id);

    const local = await client.callTool({ name: "attach_media", arguments: { blueprintId: bp.id, items: [{ segmentId: bp.segments[1].id, media: "/etc/passwd" }] } });
    expect(local.isError).toBe(true);
    expect(JSON.stringify(local.content)).toMatch(/LOCAL_FILES_DISABLED/);
    await client.close();
  });
});

describe.skipIf(!findFfmpeg())("render with a pluggable generator", () => {
  it("generateBroll uses the chosen provider, makes stills when asked, and reports it", async () => {
    const ff = findFfmpeg()!.path;
    const seen: string[] = [];
    const fake: MediaGenerator = {
      id: "fal",
      label: "fal.ai",
      kinds: ["video", "image"],
      models: { video: "v-model", image: "i-model" },
      async generate(req) {
        seen.push(`${req.kind}:${req.aspectRatio}:${req.model ?? "default"}`);
        const file = `${req.outputBase}.png`;
        const r = spawnSync(ff, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=orange:s=320x568", "-frames:v", "1", file]);
        if (r.status !== 0) throw new Error(r.stderr.toString());
        return { path: file, provider: "fal", model: req.model ?? "i-model" };
      },
    };
    const root = fs.mkdtempSync(path.join(tmp, "gen-"));
    const service = new ArchitectService(new BlueprintStore(null), noPlanner, {
      media: new MediaStore(path.join(root, "media")),
      jobs: new JobQueue(path.join(root, "renders")),
      generators: [fake],
    });
    const bp = service.createFromDraft({ draft: { title: "G", segments: [{ segment: "One." }, { segment: "Two." }] }, settings: { aspectRatio: "9:16" } });
    const result = await service.renderNow(
      bp.id,
      { quality: "draft", voiceover: "none", generateBroll: true, brollProvider: "fal", brollKind: "image", brollModel: "custom/model" },
      { allowLocalFiles: true, outputPath: path.join(root, "out.mp4") },
    );
    expect(seen).toEqual(["image:9:16:custom/model", "image:9:16:custom/model"]);
    expect(result.generatedClips).toBe(2);
    expect(result.generator).toEqual({ provider: "fal", model: "custom/model" });
    expect(result.segments.map((s) => s.picture)).toEqual(["image", "image"]);

    const missing = await service.waitRender(
      service.startRender(bp.id, { generateBroll: true, brollProvider: "openrouter" }, { allowLocalFiles: true }).id,
      30_000,
    );
    expect(missing.status).toBe("error");
    expect(missing.error?.message).toMatch(/OPENROUTER_API_KEY/);
  });
});
