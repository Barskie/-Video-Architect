/**
 * Gemini video understanding: Gemini watches the frames AND hears the audio,
 * so it can pick takes, spot dead air, judge the hook and read on-screen text.
 */
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { FileState, Type, createPartFromUri, type GoogleGenAI, type Part } from "@google/genai";
import { z } from "zod";
import { usingProxy } from "./proxy";
import {
  VideoBreakdownSchema,
  VideoReviewSchema,
  buildVideoPrompt,
  type ProductionSettings,
  type VideoTask,
} from "../src/core";

export const INLINE_LIMIT_BYTES = 18 * 1024 * 1024; // Gemini inline request cap is ~20MB
export const DEFAULT_MAX_VIDEO_BYTES = (Number(process.env.MAX_VIDEO_MB) || 500) * 1024 * 1024;

export type VideoInput =
  | { kind: "youtube"; url: string }
  | { kind: "url"; url: string }
  | { kind: "file"; path: string; mimeType?: string }
  | { kind: "bytes"; data: Buffer; mimeType: string; name?: string };

export class VideoInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VideoInputError";
  }
}

const YOUTUBE = /^https:\/\/(www\.|m\.)?(youtube\.com\/(watch\?v=|shorts\/|live\/)|youtu\.be\/)[\w-]{6,}/i;

export function isYouTubeUrl(url: string): boolean {
  return YOUTUBE.test(url);
}

const MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpeg",
  ".3gp": "video/3gpp",
  ".flv": "video/x-flv",
  ".wmv": "video/x-ms-wmv",
};

export function guessMime(name: string): string {
  return MIME_BY_EXT[path.extname(name.split("?")[0]).toLowerCase()] ?? "video/mp4";
}

/** Normalises the different ways callers can hand us a video. */
export function parseVideoInput(
  args: { videoUrl?: string; filePath?: string; videoBase64?: string; mimeType?: string },
  opts: { allowLocalFiles: boolean },
): VideoInput {
  const given = [args.videoUrl, args.filePath, args.videoBase64].filter(Boolean).length;
  if (given !== 1) throw new VideoInputError("Provide exactly one of videoUrl, filePath or videoBase64.");
  if (args.videoUrl) {
    const url = args.videoUrl.trim();
    if (isYouTubeUrl(url)) return { kind: "youtube", url };
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new VideoInputError("videoUrl is not a valid URL.");
    }
    if (parsed.protocol !== "https:") throw new VideoInputError("videoUrl must be https (or a YouTube link).");
    return { kind: "url", url };
  }
  if (args.filePath) {
    if (!opts.allowLocalFiles) {
      throw new VideoInputError("filePath is only available in the local CLI / stdio MCP server. Use videoUrl or upload the file.");
    }
    const resolved = path.resolve(args.filePath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) throw new VideoInputError(`File not found: ${args.filePath}`);
    return { kind: "file", path: resolved, mimeType: args.mimeType };
  }
  const data = Buffer.from(args.videoBase64!, "base64");
  if (data.length === 0) throw new VideoInputError("videoBase64 is empty or invalid.");
  return { kind: "bytes", data, mimeType: args.mimeType || "video/mp4" };
}

export function describeSource(input: VideoInput): { name: string; url?: string } {
  switch (input.kind) {
    case "youtube":
      return { name: `youtube_${(input.url.match(/(?:v=|youtu\.be\/|shorts\/|live\/)([\w-]+)/) ?? [])[1] ?? "video"}.mp4`, url: input.url };
    case "url":
      return { name: path.basename(new URL(input.url).pathname) || "source.mp4", url: input.url };
    case "file":
      return { name: path.basename(input.path) };
    case "bytes":
      return { name: input.name || "upload.mp4" };
  }
}

// ---------------------------------------------------------------- SSRF

export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith("::ffff:")) {
    const rest = v6.slice(7);
    // IPv4-mapped in hex form, e.g. ::ffff:7f00:1 (how URL normalizes [::ffff:127.0.0.1]).
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
    if (hex) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return isPrivateAddress(rest);
  }
  // NAT64 (64:ff9b::/96) can reach IPv4 addresses, and multicast; treat them as private too.
  if (v6.startsWith("64:ff9b:") || v6.startsWith("ff")) return true;
  return v6 === "::" || v6 === "::1" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80");
}

export async function assertPublicHost(url: string): Promise<void> {
  const { hostname } = new URL(url);
  const host = hostname.replace(/^\[|\]$/g, "");
  let addresses: string[];
  try {
    addresses = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
  } catch (err) {
    // Behind a proxy there may be no DNS here: the proxy resolves public names, and it decides what is reachable.
    // Names that only mean something on the local network are still refused.
    if (usingProxy() && host.includes(".") && !/(^|\.)(localhost|local|internal|intranet|lan|home|corp|arpa)$/i.test(host)) return;
    throw new VideoInputError(`Could not find ${hostname} (${(err as { code?: string }).code ?? "lookup failed"}).`);
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new VideoInputError(`Refusing to fetch ${hostname}: it resolves to a private or reserved address.`);
  }
}

/** Downloads an https video to a temp file, re-validating every redirect hop. */
export async function downloadVideo(url: string, maxBytes = DEFAULT_MAX_VIDEO_BYTES): Promise<{ path: string; mimeType: string }> {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    if (new URL(current).protocol !== "https:") throw new VideoInputError("Redirected to a non-https URL.");
    await assertPublicHost(current);
    const res = await fetch(current, { redirect: "manual", headers: { "User-Agent": "clip-finder/1.0" }, signal: AbortSignal.timeout(5 * 60_000) });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      current = new URL(res.headers.get("location")!, current).toString();
      continue;
    }
    if (!res.ok || !res.body) throw new VideoInputError(`Could not download video (HTTP ${res.status}).`);
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared > maxBytes) throw new VideoInputError(`Video is larger than the ${Math.round(maxBytes / 1048576)}MB limit.`);
    const type = (res.headers.get("content-type") || "").split(";")[0].trim();
    const mimeType = type.startsWith("video/") ? type : guessMime(current);
    const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "va-video-")), "source" + (path.extname(new URL(current).pathname) || ".mp4"));
    let seen = 0;
    const limiter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > maxBytes) controller.error(new VideoInputError(`Video exceeded the ${Math.round(maxBytes / 1048576)}MB limit.`));
        else controller.enqueue(chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body.pipeThrough(limiter) as never), fs.createWriteStream(tmp));
    return { path: tmp, mimeType };
  }
  throw new VideoInputError("Too many redirects.");
}

// ---------------------------------------------------- Gemini file prep

interface PreparedVideo {
  part: Part;
  cleanup: () => Promise<void>;
}

async function uploadAndWait(ai: GoogleGenAI, file: string | Blob, mimeType: string, timeoutMs: number): Promise<PreparedVideo> {
  let uploaded = await ai.files.upload({ file, config: { mimeType } });
  const deadline = Date.now() + timeoutMs;
  while (uploaded.state === FileState.PROCESSING) {
    if (Date.now() > deadline) throw new Error("Gemini is still processing the video; try again later.");
    await new Promise((r) => setTimeout(r, 3000));
    uploaded = await ai.files.get({ name: uploaded.name! });
  }
  if (uploaded.state === FileState.FAILED) throw new Error("Gemini failed to process the video file.");
  return {
    part: createPartFromUri(uploaded.uri!, uploaded.mimeType || mimeType),
    cleanup: async () => {
      await ai.files.delete({ name: uploaded.name! }).catch(() => undefined);
    },
  };
}

export async function prepareVideoPart(ai: GoogleGenAI, input: VideoInput, timeoutMs: number): Promise<PreparedVideo> {
  switch (input.kind) {
    case "youtube":
      // Gemini fetches public YouTube videos itself.
      return { part: { fileData: { fileUri: input.url } }, cleanup: async () => undefined };
    case "bytes":
      if (input.data.length <= INLINE_LIMIT_BYTES) {
        return { part: { inlineData: { data: input.data.toString("base64"), mimeType: input.mimeType } }, cleanup: async () => undefined };
      }
      return uploadAndWait(ai, new Blob([new Uint8Array(input.data)], { type: input.mimeType }), input.mimeType, timeoutMs);
    case "file":
      return uploadAndWait(ai, input.path, input.mimeType || guessMime(input.path), timeoutMs);
    case "url": {
      const downloaded = await downloadVideo(input.url);
      try {
        const prepared = await uploadAndWait(ai, downloaded.path, downloaded.mimeType, timeoutMs);
        return prepared;
      } finally {
        fs.rmSync(path.dirname(downloaded.path), { recursive: true, force: true });
      }
    }
  }
}

// ------------------------------------------------------ task schemas

const S = { type: Type.STRING };
const N = { type: Type.NUMBER };
const B = { type: Type.BOOLEAN };
const arr = (items: object) => ({ type: Type.ARRAY, items });
const obj = (properties: Record<string, object>, required = Object.keys(properties)) => ({ type: Type.OBJECT, properties, required });

const RESPONSE_SCHEMAS: Record<VideoTask, object> = {
  plan_edit: obj(
    {
      title: S,
      overallTone: S,
      footageSummary: S,
      sourceDurationSec: N,
      segments: arr(
        obj(
          {
            segment: S,
            sourceInSec: N,
            sourceOutSec: N,
            visibleNow: S,
            broll: B,
            visualConcept: S,
            primarySubject: S,
            shotType: S,
            cameraMovement: S,
            transition: S,
            onScreenText: S,
            stockQuery: arr(S),
            memeReference: S,
            generationPrompt: S,
            audioVibe: S,
            sfx: S,
          },
          ["segment", "sourceInSec", "sourceOutSec", "visibleNow", "broll", "visualConcept", "primarySubject", "transition"],
        ),
      ),
      removed: arr(obj({ sourceInSec: N, sourceOutSec: N, reason: S })),
    },
    ["title", "overallTone", "footageSummary", "segments", "removed"],
  ),
  review_cut: obj({
    summary: S,
    overallScore: N,
    hook: obj({ score: N, endsAtSec: N, technique: S, notes: S }),
    pacing: obj({ averageShotSec: N, notes: S }),
    issues: arr(obj({ atSec: N, endSec: N, severity: { type: Type.STRING, enum: ["low", "medium", "high"] }, category: S, note: S, fix: S }, ["atSec", "severity", "category", "note", "fix"])),
    strengths: arr(S),
  }),
  breakdown: obj({
    summary: S,
    durationSec: N,
    hook: obj({ endsAtSec: N, technique: S, whyItWorks: S }),
    averageShotSec: N,
    shots: arr(obj({ startSec: N, endSec: N, description: S, shotType: S, onScreenText: S, audio: S })),
    styleNotes: arr(S),
    replicationTips: arr(S),
  }),
};

export const PlanEditResultSchema = z.object({
  title: z.string().min(1),
  overallTone: z.string().default(""),
  footageSummary: z.string().default(""),
  sourceDurationSec: z.number().nonnegative().optional(),
  segments: z
    .array(
      z.object({
        segment: z.string().min(1),
        sourceInSec: z.number().nonnegative(),
        sourceOutSec: z.number().nonnegative(),
        visibleNow: z.string().default(""),
        broll: z.boolean().default(true),
        visualConcept: z.string().default(""),
        primarySubject: z.string().optional(),
        shotType: z.string().optional(),
        cameraMovement: z.string().optional(),
        transition: z.string().optional(),
        onScreenText: z.string().optional(),
        stockQuery: z.array(z.string()).optional(),
        memeReference: z.string().optional(),
        generationPrompt: z.string().optional(),
        audioVibe: z.string().optional(),
        sfx: z.string().optional(),
      }),
    )
    .min(1),
  removed: z.array(z.object({ sourceInSec: z.number(), sourceOutSec: z.number(), reason: z.string() })).default([]),
});
export type PlanEditResult = z.infer<typeof PlanEditResultSchema>;

export const VIDEO_RESULT_SCHEMAS = {
  plan_edit: PlanEditResultSchema,
  review_cut: VideoReviewSchema,
  breakdown: VideoBreakdownSchema,
} as const;

export interface WatchOptions {
  instructions?: string;
  blueprintSummary?: string;
  /** Frames per second Gemini samples (default 1). Higher = tighter cut points, more tokens. */
  sampleFps?: number;
}

export function buildWatchRequest(task: VideoTask, settings: ProductionSettings, opts: WatchOptions) {
  return {
    prompt: buildVideoPrompt(task, settings, opts),
    responseSchema: RESPONSE_SCHEMAS[task],
  };
}
