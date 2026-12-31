/**
 * Background render jobs. Renders run one at a time (they are CPU heavy);
 * state is mirrored to <dir>/<id>.json so a restarted server still knows
 * about finished videos.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BrollResult } from "./broll";

export type JobStatus = "queued" | "running" | "done" | "error";

export interface RenderJobResult {
  blueprintId: string;
  blueprintRevision: number;
  /** Absolute path of the MP4 on this machine. */
  path: string;
  durationSec: number;
  width: number;
  height: number;
  bytes: number;
  voiceover: string | null;
  generatedClips: number;
  /** Real clips found and attached by findBroll. */
  foundClips?: { segmentId: string; ref: string; title: string; rights: string }[];
  /** Set by edit-kit jobs: the folder and its manifest. */
  kit?: { dir: string; manifest: string };
  /** Who generated the B-roll, when generateBroll was on. */
  generator?: { provider: string; model: string };
  segments: { id: string; picture: string; audio: string }[];
  warnings: string[];
}

export interface RenderJob {
  id: string;
  kind: "render" | "make" | "kit" | "broll";
  status: JobStatus;
  stage: string;
  progress: number;
  message: string;
  blueprintId?: string;
  createdAt: string;
  updatedAt: string;
  result?: RenderJobResult;
  /** Result of a B-roll search (kind "broll"), which makes no video. */
  broll?: BrollResult;
  error?: { code: string; message: string };
}

export type JobUpdate = (patch: Partial<Pick<RenderJob, "stage" | "progress" | "message" | "blueprintId" | "broll">>) => void;

const ID = /^rnd_[A-Za-z0-9_-]{16,40}$/;

export class JobQueue {
  private readonly jobs = new Map<string, RenderJob>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const job = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as RenderJob;
        if (!ID.test(job.id)) continue;
        if (job.status === "queued" || job.status === "running") {
          job.status = "error";
          job.error = { code: "INTERRUPTED", message: "The server restarted before this render finished. Start it again." };
        }
        this.jobs.set(job.id, job);
      } catch {
        // ignore corrupt entries
      }
    }
  }

  static isValidId(id: string) {
    return ID.test(id);
  }

  newId() {
    return "rnd_" + crypto.randomBytes(15).toString("base64url");
  }

  /** Where a job's MP4 is written by default. */
  videoPath(id: string) {
    return path.join(this.dir, `${id}.mp4`);
  }

  private save(job: RenderJob) {
    job.updatedAt = new Date().toISOString();
    this.jobs.set(job.id, job);
    fs.writeFileSync(path.join(this.dir, `${job.id}.json`), JSON.stringify(job, null, 1));
    if (job.status === "done" || job.status === "error") {
      for (const w of this.waiters.get(job.id) ?? []) w();
      this.waiters.delete(job.id);
    }
  }

  start(
    kind: RenderJob["kind"],
    run: (job: RenderJob, update: JobUpdate) => Promise<RenderJobResult | undefined>,
    opts: { blueprintId?: string; id?: string } = {},
  ): RenderJob {
    const now = new Date().toISOString();
    const job: RenderJob = {
      id: opts.id ?? this.newId(),
      kind,
      status: "queued",
      stage: "queued",
      progress: 0,
      message: "Waiting for the renderer",
      blueprintId: opts.blueprintId,
      createdAt: now,
      updatedAt: now,
    };
    this.save(job);
    let lastWrite = 0;
    const update: JobUpdate = (patch) => {
      Object.assign(job, patch);
      // Throttle disk writes for chatty progress.
      if (Date.now() - lastWrite > 400) {
        lastWrite = Date.now();
        this.save(job);
      } else this.jobs.set(job.id, job);
    };
    this.chain = this.chain.then(async () => {
      job.status = "running";
      job.stage = "starting";
      this.save(job);
      try {
        job.result = await run(job, update);
        job.status = "done";
        job.stage = "done";
        job.progress = 1;
        job.message = job.broll ? "B-roll ready" : "Video ready";
      } catch (err) {
        const e = err as { code?: string; message?: string };
        job.status = "error";
        job.error = { code: e.code ?? "RENDER_FAILED", message: e.message ?? String(err) };
        job.message = job.error.message;
      }
      this.save(job);
    });
    return { ...job };
  }

  get(id: string): RenderJob | undefined {
    const j = this.jobs.get(id);
    return j ? { ...j } : undefined;
  }

  list(limit = 50): RenderJob[] {
    return [...this.jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  }

  /** Resolves when the job finishes or after timeoutMs, whichever comes first. */
  async wait(id: string, timeoutMs: number): Promise<RenderJob | undefined> {
    const job = this.jobs.get(id);
    if (!job || job.status === "done" || job.status === "error" || timeoutMs <= 0) return this.get(id);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, timeoutMs);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      if (!this.waiters.has(id)) this.waiters.set(id, new Set());
      this.waiters.get(id)!.add(done);
    });
    return this.get(id);
  }
}
