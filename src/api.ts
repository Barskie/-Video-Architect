import type { ProductionSettingsInput, SegmentOperation, VideoBlueprint, VideoBreakdown, VideoReview, VideoTask } from "./core";

const TOKEN_KEY = "video-architect:apiToken";

export function getToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setToken(token: string) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // storage unavailable — token lives for this session only
  }
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const res = await fetch(`/api/v1${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...init.headers,
    },
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    throw new ApiError(text.slice(0, 200) || res.statusText, res.status, "BAD_RESPONSE");
  }
  if (!res.ok) {
    const err = (body as { error?: { message?: string; code?: string } })?.error;
    throw new ApiError(err?.message ?? res.statusText, res.status, err?.code ?? "HTTP_ERROR");
  }
  return body as T;
}

export interface Capabilities {
  aiPlanner: { provider: string; model: string } | null;
  videoUnderstanding: { provider: string; model: string; tasks: VideoTask[] } | null;
  rendering: {
    ffmpeg: string;
    captions: boolean;
    voiceover: { provider: 'gemini' | 'system'; model?: string | null } | null;
    brollGeneration: { provider: string; model?: string } | null;
  } | null;
  generators?: BrollGenerator[];
  clipSources?: { source: string; ready: boolean; needs?: string }[];
  notes?: string;
  modes: string[];
  mcp: string;
  openapi: string;
}

export type VideoAnalysis =
  | { task: "plan_edit"; blueprint: VideoBlueprint; footageSummary: string; removed: { sourceInSec: number; sourceOutSec: number; reason: string }[] }
  | { task: "review_cut"; review: VideoReview }
  | { task: "breakdown"; breakdown: VideoBreakdown };

export interface VideoOptions {
  task: VideoTask;
  title?: string;
  instructions?: string;
  blueprintId?: string;
  sampleFps?: number;
  settings: ProductionSettingsInput;
}

export interface MediaRecord {
  id: string;
  name: string;
  kind: 'video' | 'image' | 'audio' | 'other';
  mimeType: string;
  bytes: number;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  origin: 'upload' | 'file' | 'url' | 'generated';
  createdAt: string;
}

export type BrollProvider = 'veo' | 'fal' | 'higgsfield' | 'openrouter';

export interface BrollGenerator {
  provider: BrollProvider;
  label: string;
  kinds: ('video' | 'image')[];
  models: { video?: string; image?: string };
}

export interface RenderOptions {
  voiceover?: 'auto' | 'gemini' | 'system' | 'none';
  voice?: string;
  captions?: boolean;
  titles?: boolean;
  quality?: 'draft' | 'standard' | 'high';
  findBroll?: boolean;
  clipRights?: "reusable" | "any";
  generateBroll?: boolean;
  brollProvider?: 'auto' | BrollProvider;
  brollModel?: string;
  brollKind?: 'video' | 'image';
  maxGeneratedClips?: number;
  sourceMedia?: string;
  music?: string;
}

export interface RenderView {
  id: string;
  status: 'queued' | 'running' | 'done' | 'error';
  stage: string;
  progress: number;
  message: string;
  blueprintId?: string;
  blueprintRevision?: number;
  error?: { code: string; message: string };
  video?: { downloadUrl: string; durationSec: number; width: number; height: number; bytes: number };
  voiceover?: string | null;
  generatedClips?: number;
  foundClips?: { segmentId: string; title: string; rights: string }[];
  generator?: { provider: string; model: string };
  shots?: { id: string; picture: string; audio: string }[];
  warnings?: string[];
}

export interface BlueprintSummary {
  id: string;
  title: string;
  revision: number;
  segments: number;
  totalDurationSec: number;
  updatedAt: string;
}

export const api = {
  capabilities: () => request<Capabilities>("/"),
  analyze: (body: { script: string; title?: string; mode: string; settings: ProductionSettingsInput }) =>
    request<VideoBlueprint>("/blueprints/analyze", { method: "POST", body: JSON.stringify(body) }),
  analyzeVideoUrl: (videoUrl: string, opts: VideoOptions) =>
    request<VideoAnalysis>("/videos/analyze", { method: "POST", body: JSON.stringify({ videoUrl, ...opts }) }),
  uploadVideo: (file: File, opts: VideoOptions) => {
    const q = new URLSearchParams({ task: opts.task, name: file.name, settings: JSON.stringify(opts.settings) });
    if (opts.title) q.set("title", opts.title);
    if (opts.instructions) q.set("instructions", opts.instructions);
    if (opts.blueprintId) q.set("blueprintId", opts.blueprintId);
    if (opts.sampleFps) q.set("sampleFps", String(opts.sampleFps));
    return request<VideoAnalysis>(`/videos/analyze?${q}`, {
      method: "POST",
      body: file,
      headers: { "content-type": file.type || "video/mp4" },
    });
  },
  import: (blueprint: unknown) => request<VideoBlueprint>("/blueprints/import", { method: "POST", body: JSON.stringify({ blueprint }) }),
  list: () => request<{ blueprints: BlueprintSummary[] }>("/blueprints?limit=20"),
  get: (id: string) => request<VideoBlueprint>(`/blueprints/${encodeURIComponent(id)}`),
  remove: (id: string) => request<void>(`/blueprints/${encodeURIComponent(id)}`, { method: "DELETE" }),
  edit: (id: string, operations: SegmentOperation[], expectedRevision: number) =>
    request<VideoBlueprint>(`/blueprints/${encodeURIComponent(id)}/operations`, {
      method: "POST",
      body: JSON.stringify({ operations, expectedRevision }),
    }),
  uploadMedia: (file: File) =>
    request<MediaRecord>(`/media?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      body: file,
      headers: { 'content-type': file.type || 'application/octet-stream' },
    }),
  listMedia: () => request<{ media: MediaRecord[] }>('/media'),
  render: (id: string, opts: RenderOptions) =>
    request<RenderView>(`/blueprints/${encodeURIComponent(id)}/render`, { method: 'POST', body: JSON.stringify(opts) }),
  getRender: (id: string, waitSec = 0) => request<RenderView>(`/renders/${encodeURIComponent(id)}?waitSec=${waitSec}`),
  retime: (id: string, settings: ProductionSettingsInput, expectedRevision: number) =>
    request<VideoBlueprint>(`/blueprints/${encodeURIComponent(id)}/retime`, {
      method: "POST",
      body: JSON.stringify({ settings, expectedRevision }),
    }),
};
