/**
 * B-roll generators: text → video clip or image, from whichever provider the
 * user has a key for. Each one submits a job, polls it, and downloads the
 * result to disk, so the renderer can use it like any other media file.
 *
 *   veo         GEMINI_API_KEY                       Google Veo (video)
 *   fal         FAL_KEY                              fal.ai: hundreds of image + video models
 *   higgsfield  HF_API_KEY_ID + HF_API_KEY_SECRET    Higgsfield API: Kling, Seedance, Wan, Soul…
 *   openrouter  OPENROUTER_API_KEY                   OpenRouter image + video models
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Planner } from "./gemini";

export const GENERATOR_IDS = ["veo", "fal", "higgsfield", "openrouter"] as const;
export type GeneratorId = (typeof GENERATOR_IDS)[number];
export type GenKind = "video" | "image";

export interface GenRequest {
  prompt: string;
  kind: GenKind;
  aspectRatio: "16:9" | "9:16" | "1:1";
  /** Shot length. Providers snap it to what the model accepts; the renderer loops or trims to fit. */
  durationSec: number;
  negativePrompt?: string;
  /** Provider model id; defaults per provider and kind. */
  model?: string;
  /** Extra model-specific input fields, merged into the request body. */
  params?: Record<string, unknown>;
  /** Output path without extension; the extension comes from the downloaded file. */
  outputBase: string;
  signal?: AbortSignal;
}

export interface GenResult {
  path: string;
  provider: GeneratorId;
  model: string;
}

export interface MediaGenerator {
  id: GeneratorId;
  label: string;
  kinds: GenKind[];
  models: Partial<Record<GenKind, string>>;
  generate(req: GenRequest): Promise<GenResult>;
}

export class GenError extends Error {
  constructor(
    message: string,
    readonly code: "GEN_UNAVAILABLE" | "GEN_FAILED" = "GEN_FAILED",
  ) {
    super(message);
    this.name = "GenError";
  }
}

export interface GenOptions {
  fetch?: typeof fetch;
  /** Poll interval (ms). */
  pollMs?: number;
  /** Give up on one job after this long (ms). */
  timeoutMs?: number;
}

type Env = Record<string, string | undefined>;
const DEFAULT_TIMEOUT = 15 * 60_000;

// ------------------------------------------------------------- helpers

function realKey(v: string | undefined): string | undefined {
  return v && !/^MY_|^your[-_]/i.test(v) ? v : undefined;
}

const snap468 = (d: number) => (d <= 4 ? 4 : d <= 6 ? 6 : 8);
const clampInt = (d: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.ceil(d)));

async function sleep(ms: number, signal?: AbortSignal) {
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new GenError("Cancelled."));
    });
  });
}

function errText(body: unknown): string {
  if (!body || typeof body !== "object") return String(body ?? "");
  const b = body as Record<string, unknown>;
  const e = b.error ?? b.detail ?? b.message;
  if (typeof e === "string") return e;
  if (e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string") return (e as { message: string }).message;
  return JSON.stringify(e ?? body).slice(0, 500);
}

async function requestJson(f: typeof fetch, url: string, init: RequestInit, what: string): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await f(url, init);
  } catch (err) {
    throw new GenError(`${what}: ${err instanceof Error ? err.message : err}`);
  }
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    /* keep text */
  }
  if (!res.ok) throw new GenError(`${what} failed (${res.status}): ${errText(body)}`);
  if (!body || typeof body !== "object") throw new GenError(`${what}: unexpected response.`);
  return body as Record<string, unknown>;
}

async function poll<T>(
  check: () => Promise<{ done: true; value: T } | { done: false }>,
  opts: { pollMs: number; timeoutMs: number; signal?: AbortSignal; what: string },
): Promise<T> {
  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    const r = await check();
    if (r.done) return r.value;
    if (Date.now() > deadline) throw new GenError(`${opts.what} timed out after ${Math.round(opts.timeoutMs / 1000)}s.`);
    await sleep(opts.pollMs, opts.signal);
  }
}

const EXT_BY_TYPE: Record<string, string> = {
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

function extFor(contentType: string | null, url: string, kind: GenKind): string {
  const t = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (EXT_BY_TYPE[t]) return EXT_BY_TYPE[t];
  const fromUrl = path.extname(new URL(url).pathname).toLowerCase();
  if (/^\.(mp4|mov|webm|png|jpe?g|webp|gif)$/.test(fromUrl)) return fromUrl;
  return kind === "video" ? ".mp4" : ".png";
}

async function download(f: typeof fetch, url: string, base: string, kind: GenKind, headers?: Record<string, string>): Promise<string> {
  if (url.startsWith("data:")) {
    const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
    if (!m) throw new GenError("Generator returned an unreadable data URL.");
    const file = base + (EXT_BY_TYPE[m[1] ?? ""] ?? (kind === "video" ? ".mp4" : ".png"));
    fs.writeFileSync(file, m[2] ? Buffer.from(m[3], "base64") : Buffer.from(decodeURIComponent(m[3])));
    return file;
  }
  if (!/^https:\/\//i.test(url)) throw new GenError(`Generator returned a non-https URL: ${url.slice(0, 100)}`);
  const res = await f(url, { headers });
  if (!res.ok) throw new GenError(`Downloading the generated ${kind} failed (${res.status}).`);
  const file = base + extFor(res.headers.get("content-type"), url, kind);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  if (fs.statSync(file).size === 0) throw new GenError(`The generated ${kind} was empty.`);
  return file;
}

/** First media URL in a provider result: video.url, videos[0].url, images[0].url, image.url, output… */
export function findOutputUrl(out: unknown, kind: GenKind): string | undefined {
  if (!out || typeof out !== "object") return undefined;
  const o = out as Record<string, unknown>;
  const url = (v: unknown): string | undefined => {
    if (typeof v === "string" && /^(https:|data:)/.test(v)) return v;
    if (v && typeof v === "object") {
      const r = v as Record<string, unknown>;
      return url(r.url) ?? url(r.uri) ?? (typeof r.b64_json === "string" ? `data:${kind === "video" ? "video/mp4" : "image/png"};base64,${r.b64_json}` : undefined);
    }
    return undefined;
  };
  const first = (v: unknown) => (Array.isArray(v) ? url(v[0]) : url(v));
  const order = kind === "video" ? ["video", "videos", "output", "data", "images", "image"] : ["images", "image", "data", "output", "video"];
  for (const k of order) {
    const u = first(o[k]);
    if (u) return u;
  }
  return undefined;
}

// ------------------------------------------------------------- providers

function veo(planner: Planner): MediaGenerator | null {
  if (!planner.available || !planner.generateClip) return null;
  return {
    id: "veo",
    label: "Google Veo",
    kinds: ["video"],
    models: { video: planner.veoModel },
    async generate(req) {
      if (req.kind !== "video") throw new GenError("Veo only makes video clips.", "GEN_UNAVAILABLE");
      const file = `${req.outputBase}.mp4`;
      await planner.generateClip!(req.prompt, {
        aspectRatio: req.aspectRatio === "16:9" ? "16:9" : "9:16",
        durationSec: snap468(req.durationSec),
        negativePrompt: req.negativePrompt,
        outputPath: file,
      });
      return { path: file, provider: "veo", model: planner.veoModel ?? "veo" };
    },
  };
}

function fal(env: Env, o: Required<GenOptions>): MediaGenerator | null {
  const key = realKey(env.FAL_KEY ?? env.FAL_API_KEY);
  if (!key) return null;
  const models = { video: env.FAL_VIDEO_MODEL || "fal-ai/veo3.1/fast", image: env.FAL_IMAGE_MODEL || "fal-ai/nano-banana-2" };
  const headers = { Authorization: `Key ${key}`, "Content-Type": "application/json" };
  return {
    id: "fal",
    label: "fal.ai",
    kinds: ["video", "image"],
    models,
    async generate(req) {
      const model = req.model || models[req.kind];
      const input: Record<string, unknown> = { prompt: req.prompt, aspect_ratio: req.aspectRatio };
      if (req.negativePrompt) input.negative_prompt = req.negativePrompt;
      if (req.kind === "video") {
        if (/veo/i.test(model)) Object.assign(input, { duration: `${snap468(req.durationSec)}s`, generate_audio: false });
        else if (/kling/i.test(model)) input.duration = req.durationSec <= 5 ? "5" : "10";
      }
      Object.assign(input, req.params);
      const queued = await requestJson(o.fetch, `https://queue.fal.run/${model}`, { method: "POST", headers, body: JSON.stringify(input), signal: req.signal }, `fal.ai ${model}`);
      const statusUrl = String(queued.status_url ?? "");
      const responseUrl = String(queued.response_url ?? "");
      if (!statusUrl || !responseUrl) throw new GenError(`fal.ai ${model}: no request handle returned.`);
      await poll(
        async () => {
          const s = await requestJson(o.fetch, statusUrl, { headers, signal: req.signal }, `fal.ai status`);
          if (s.status === "COMPLETED") {
            if (s.error) throw new GenError(`fal.ai ${model} failed: ${errText(s)}`);
            return { done: true, value: true };
          }
          if (s.status === "FAILED" || s.status === "ERROR") throw new GenError(`fal.ai ${model} failed: ${errText(s)}`);
          return { done: false };
        },
        { pollMs: o.pollMs, timeoutMs: o.timeoutMs, signal: req.signal, what: `fal.ai ${model}` },
      );
      const out = await requestJson(o.fetch, responseUrl, { headers, signal: req.signal }, `fal.ai ${model} result`);
      const url = findOutputUrl(out, req.kind);
      if (!url) throw new GenError(`fal.ai ${model} returned no ${req.kind} (it may have been filtered).`);
      return { path: await download(o.fetch, url, req.outputBase, req.kind), provider: "fal", model };
    },
  };
}

function higgsfield(env: Env, o: Required<GenOptions>): MediaGenerator | null {
  const creds =
    realKey(env.HF_API_KEY_ID) && realKey(env.HF_API_KEY_SECRET)
      ? `${env.HF_API_KEY_ID}:${env.HF_API_KEY_SECRET}`
      : realKey(env.HF_CREDENTIALS ?? env.HIGGSFIELD_API_KEY);
  if (!creds) return null;
  const base = (env.HIGGSFIELD_API_URL || "https://api.higgsfield.ai").replace(/\/$/, "");
  const models = {
    video: env.HIGGSFIELD_VIDEO_MODEL || "kling-video/v3.0/pro/text-to-video",
    image: env.HIGGSFIELD_IMAGE_MODEL || "higgsfield-ai/soul/v2/standard",
  };
  const auth = { Authorization: `Key ${creds}` };
  return {
    id: "higgsfield",
    label: "Higgsfield",
    kinds: ["video", "image"],
    models,
    async generate(req) {
      const model = (req.model || models[req.kind]).replace(/^\/+/, "");
      const input: Record<string, unknown> = { prompt: req.prompt };
      if (req.kind === "video") {
        input.aspect_ratio = req.aspectRatio;
        if (/kling/i.test(model)) Object.assign(input, { duration: clampInt(req.durationSec, 3, 15), sound: "off" });
      }
      Object.assign(input, req.params);
      const queued = await requestJson(
        o.fetch,
        `${base}/${model}`,
        {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify(input),
          signal: req.signal,
        },
        `Higgsfield ${model}`,
      );
      const statusUrl = String(queued.status_url ?? (queued.request_id ? `${base}/requests/${queued.request_id}/status` : ""));
      if (!statusUrl) throw new GenError(`Higgsfield ${model}: no request id returned.`);
      const out = await poll<Record<string, unknown>>(
        async () => {
          const s = await requestJson(o.fetch, statusUrl, { headers: auth, signal: req.signal }, "Higgsfield status");
          if (s.status === "completed") return { done: true, value: s };
          if (s.status === "nsfw") throw new GenError(`Higgsfield ${model}: rejected by content moderation.`);
          if (s.status === "failed" || s.status === "canceled" || s.status === "cancelled") throw new GenError(`Higgsfield ${model} ${s.status}: ${errText(s)}`);
          return { done: false };
        },
        { pollMs: o.pollMs, timeoutMs: o.timeoutMs, signal: req.signal, what: `Higgsfield ${model}` },
      );
      const url = findOutputUrl(out, req.kind);
      if (!url) throw new GenError(`Higgsfield ${model} returned no ${req.kind}.`);
      return { path: await download(o.fetch, url, req.outputBase, req.kind), provider: "higgsfield", model };
    },
  };
}

function openrouter(env: Env, o: Required<GenOptions>): MediaGenerator | null {
  const key = realKey(env.OPENROUTER_API_KEY);
  if (!key) return null;
  const origin = (env.OPENROUTER_API_ORIGIN || "https://openrouter.ai").replace(/\/$/, "");
  const models = {
    video: env.OPENROUTER_VIDEO_MODEL || "google/veo-3.1-lite",
    image: env.OPENROUTER_IMAGE_MODEL || "bytedance-seed/seedream-4.5",
  };
  const auth = { Authorization: `Bearer ${key}`, "X-Title": "Video Architect" };
  const ours = (u: string) => u.startsWith(`${origin}/`);
  return {
    id: "openrouter",
    label: "OpenRouter",
    kinds: ["video", "image"],
    models,
    async generate(req) {
      const model = req.model || models[req.kind];
      const json = { ...auth, "Content-Type": "application/json" };
      if (req.kind === "image") {
        const out = await requestJson(
          o.fetch,
          `${origin}/api/v1/images`,
          { method: "POST", headers: json, body: JSON.stringify({ model, prompt: req.prompt, aspect_ratio: req.aspectRatio, response_format: "url", ...req.params }), signal: req.signal },
          `OpenRouter ${model}`,
        );
        const url = findOutputUrl(out, "image");
        if (!url) throw new GenError(`OpenRouter ${model} returned no image.`);
        return { path: await download(o.fetch, url, req.outputBase, "image", ours(url) ? auth : undefined), provider: "openrouter", model };
      }
      const body: Record<string, unknown> = {
        model,
        prompt: req.prompt,
        aspect_ratio: req.aspectRatio,
        duration: /veo/i.test(model) ? snap468(req.durationSec) : clampInt(req.durationSec, 2, 15),
        resolution: "720p",
        generate_audio: false,
        ...req.params,
      };
      const job = await requestJson(o.fetch, `${origin}/api/v1/videos`, { method: "POST", headers: json, body: JSON.stringify(body), signal: req.signal }, `OpenRouter ${model}`);
      const pollUrl = String(job.polling_url ?? (job.id ? `${origin}/api/v1/videos/${job.id}` : ""));
      if (!pollUrl || !ours(pollUrl)) throw new GenError(`OpenRouter ${model}: no job id returned.`);
      const done = await poll<Record<string, unknown>>(
        async () => {
          const s = await requestJson(o.fetch, pollUrl, { headers: auth, signal: req.signal }, "OpenRouter video status");
          if (s.status === "completed") return { done: true, value: s };
          if (["failed", "cancelled", "canceled", "expired"].includes(String(s.status))) throw new GenError(`OpenRouter ${model} ${s.status}: ${errText(s)}`);
          return { done: false };
        },
        { pollMs: o.pollMs, timeoutMs: o.timeoutMs, signal: req.signal, what: `OpenRouter ${model}` },
      );
      const unsigned = Array.isArray(done.unsigned_urls) ? String(done.unsigned_urls[0] ?? "") : "";
      const signed = Array.isArray(done.urls) ? String(done.urls[0] ?? "") : "";
      const url = unsigned && ours(unsigned) ? unsigned : signed || findOutputUrl(done, "video");
      if (!url) throw new GenError(`OpenRouter ${model} returned no video.`);
      return { path: await download(o.fetch, url, req.outputBase, "video", ours(url) ? auth : undefined), provider: "openrouter", model };
    },
  };
}

// ------------------------------------------------------------- registry

/** Generators the server has keys for, in auto-pick order (BROLL_PROVIDER first if set). */
export function configuredGenerators(planner: Planner, env: Env = process.env, opts: GenOptions = {}): MediaGenerator[] {
  const o: Required<GenOptions> = {
    fetch: opts.fetch ?? fetch,
    pollMs: opts.pollMs ?? (Number(env.GEN_POLL_MS) || 5000),
    timeoutMs: opts.timeoutMs ?? (Number(env.GEN_TIMEOUT_MS) || DEFAULT_TIMEOUT),
  };
  const all = [veo(planner), fal(env, o), higgsfield(env, o), openrouter(env, o)].filter((g): g is MediaGenerator => Boolean(g));
  const preferred = env.BROLL_PROVIDER;
  return preferred ? [...all.filter((g) => g.id === preferred), ...all.filter((g) => g.id !== preferred)] : all;
}

export function pickGenerator(gens: MediaGenerator[], provider: GeneratorId | "auto", kind: GenKind): MediaGenerator {
  const keyHint: Record<GeneratorId, string> = {
    veo: "GEMINI_API_KEY",
    fal: "FAL_KEY",
    higgsfield: "HF_API_KEY_ID + HF_API_KEY_SECRET",
    openrouter: "OPENROUTER_API_KEY",
  };
  if (provider !== "auto") {
    const g = gens.find((x) => x.id === provider);
    if (!g) throw new GenError(`B-roll provider "${provider}" is not configured: set ${keyHint[provider]} on the server.`, "GEN_UNAVAILABLE");
    if (!g.kinds.includes(kind)) throw new GenError(`${g.label} can't make ${kind}s; use brollKind "${g.kinds[0]}" or another provider.`, "GEN_UNAVAILABLE");
    return g;
  }
  const g = gens.find((x) => x.kinds.includes(kind));
  if (!g) {
    throw new GenError(
      `No ${kind} generator configured. Set one of ${(kind === "image" ? GENERATOR_IDS.filter((i) => i !== "veo") : GENERATOR_IDS).map((i) => keyHint[i]).join(", ")}.`,
      "GEN_UNAVAILABLE",
    );
  }
  return g;
}

/** Runs fn over items with at most `limit` in flight. */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
