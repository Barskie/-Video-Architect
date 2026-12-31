import {
  BlueprintDraftSchema,
  VideoBlueprintSchema,
  applySegmentOperation,
  buildBlueprint,
  exportBlueprint,
  heuristicDraft,
  resolveSettings,
  retimeBlueprint,
  segmentToDraft,
  type BlueprintDraft,
  type ExportFormat,
  type NleExportOptions,
  type ProductionSettingsInput,
  type QaIssue,
  type SegmentOperation,
  type VideoBlueprint,
  type VideoBreakdown,
  type VideoReview,
  type VideoTask,
} from "../src/core";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { brollPipeline, type BrollRequest, type BrollResult } from "./broll";
import { ClipError, ClipFinder } from "./clips";
import { findFfmpeg } from "./ffmpeg";
import { LlmError, type Planner } from "./gemini";
import { configuredGenerators, type MediaGenerator } from "./generators";
import { JobQueue, type RenderJob } from "./jobs";
import { MediaError, MediaStore } from "./media";
import { kitPipeline, makeVideoPipeline, renderPipeline, type MakeVideoRequest, type RenderRequest } from "./pipeline";
import { renderKit } from "./kit";
import { findFont } from "./render";
import { BlueprintStore } from "./store";
import { UploadLinks } from "./uploads";
import { VideoInputError, describeSource, isYouTubeUrl, type PlanEditResult, type VideoInput } from "./video";
import { systemVoiceEngine } from "./voice";
import { YtDlpError } from "./ytdlp";

export type VideoSource = VideoInput | { kind: "media"; id: string };

export type AnalyzeMode = "auto" | "ai" | "heuristic";

export type VideoAnalysisResult =
  | { task: "plan_edit"; blueprint: VideoBlueprint; footageSummary: string; removed: PlanEditResult["removed"] }
  | { task: "review_cut"; review: VideoReview }
  | { task: "breakdown"; breakdown: VideoBreakdown };

export class ServiceError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "ServiceError";
  }
}

export class ArchitectService {
  readonly media: MediaStore;
  readonly jobs: JobQueue;
  readonly uploads: UploadLinks;
  /** Finds and pulls real clips (YouTube, Giphy, stock, Wikimedia, NASA, any link). */
  readonly clips: ClipFinder;
  private readonly generatorOverride?: MediaGenerator[];

  constructor(
    readonly store: BlueprintStore,
    readonly planner: Planner,
    opts: { media?: MediaStore; jobs?: JobQueue; uploads?: UploadLinks; generators?: MediaGenerator[]; clips?: ClipFinder } = {},
  ) {
    this.generatorOverride = opts.generators;
    const tmp = opts.media && opts.jobs ? "" : fs.mkdtempSync(path.join(os.tmpdir(), "video-architect-"));
    this.media = opts.media ?? new MediaStore(path.join(tmp, "media"));
    this.jobs = opts.jobs ?? new JobQueue(path.join(tmp, "renders"));
    this.uploads = opts.uploads ?? new UploadLinks(this.media.dir);
    this.clips = opts.clips ?? new ClipFinder(this.media);
  }

  /** B-roll generators this server has keys for (Veo, fal.ai, Higgsfield, OpenRouter). */
  generators(): MediaGenerator[] {
    return this.generatorOverride ?? configuredGenerators(this.planner);
  }

  capabilities() {
    const video = this.planner.available && Boolean(this.planner.watch);
    const ff = findFfmpeg();
    const voice = this.planner.available && this.planner.speak ? "gemini" : systemVoiceEngine() ? "system" : null;
    const gens = this.generators().map((g) => ({ provider: g.id, label: g.label, kinds: g.kinds, models: g.models }));
    const gemini = Boolean(this.planner.watch);
    return {
      aiPlanner: this.planner.available ? { provider: this.planner.provider ?? "gemini", model: this.planner.model } : null,
      modes: this.planner.available ? ["auto", "ai", "heuristic"] : ["auto", "heuristic"],
      videoUnderstanding: video
        ? { provider: "gemini", model: this.planner.videoModel ?? this.planner.model, tasks: ["plan_edit", "review_cut", "breakdown"] }
        : null,
      rendering: ff
        ? {
            ffmpeg: ff.version,
            h264: ff.h264,
            captions: ff.drawtext && Boolean(findFont()),
            voiceover: voice ? { provider: voice, model: voice === "gemini" ? this.planner.ttsModel : systemVoiceEngine() } : null,
            brollGeneration: gens[0] ? { provider: gens[0].provider, model: gens[0].models.video ?? gens[0].models.image } : null,
          }
        : null,
      generators: gens,
      clipSources: this.clips.status(),
      notes: [
        gemini
          ? undefined
          : this.planner.available
            ? `GEMINI_API_KEY is not set: video watching, Gemini voiceover and Veo are disabled (scripts are planned by ${this.planner.provider ?? "another model"}).`
            : "No AI key is set. If you are an AI agent, plan the shots yourself and send them with create_blueprint_from_segments; the server times, checks and renders them. Otherwise scripts get offline heuristic planning. ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY or GEMINI_API_KEY turns on server-side AI planning; only Gemini watches video.",
        gens.length ? undefined : "No B-roll generator configured: set FAL_KEY, HF_API_KEY_ID/HF_API_KEY_SECRET, OPENROUTER_API_KEY or GEMINI_API_KEY to generate clips, or attach your own media.",
        ff ? undefined : "ffmpeg not found: install it (or set FFMPEG_PATH) to render MP4s. Planning and timeline exports still work.",
      ]
        .filter(Boolean)
        .join(" ") || undefined,
    };
  }

  // ------------------------------------------------------------ rendering

  /** Starts a background render; poll with getRender / waitRender. */
  startRender(blueprintId: string, req: RenderRequest, opts: { allowLocalFiles: boolean }): RenderJob {
    this.get(blueprintId); // 404 early
    const id = this.jobs.newId();
    return this.jobs.start(
      "render",
      (_job, update) => renderPipeline(this, blueprintId, req, { allowLocalFiles: opts.allowLocalFiles, update, defaultOutput: this.jobs.videoPath(id) }),
      { blueprintId, id },
    );
  }

  /** Starts a background script/footage → finished video job. */
  startMake(req: MakeVideoRequest, opts: { allowLocalFiles: boolean }): RenderJob {
    const id = this.jobs.newId();
    return this.jobs.start(
      "make",
      (_job, update) => makeVideoPipeline(this, req, { allowLocalFiles: opts.allowLocalFiles, update, defaultOutput: this.jobs.videoPath(id) }),
      { id },
    );
  }

  /** Starts a background job that writes an edit kit folder. */
  startKit(blueprintId: string, req: RenderRequest & { outputDir?: string }, opts: { allowLocalFiles: boolean }): RenderJob {
    this.get(blueprintId);
    return this.jobs.start("kit", (_job, update) => kitPipeline(this, blueprintId, req, { allowLocalFiles: opts.allowLocalFiles, update }), { blueprintId });
  }

  kitNow(blueprintId: string, req: RenderRequest & { outputDir?: string }, onProgress?: (m: string) => void) {
    return kitPipeline(this, blueprintId, req, { allowLocalFiles: true, update: (p) => p.message && onProgress?.(p.message) });
  }

  /** Re-renders an edit kit from its edit.json, as a background job. */
  startKitRender(dir: string, opts: { outputPath?: string; quality?: "draft" | "standard" | "high" }): RenderJob {
    const id = this.jobs.newId();
    return this.jobs.start("kit", async (_job, update) => {
      const r = await renderKit(dir, { ...opts, onProgress: (message, done, total) => update({ stage: "render", progress: done / total, message }) });
      return {
        blueprintId: "",
        blueprintRevision: 0,
        path: r.path,
        durationSec: r.durationSec,
        width: r.width,
        height: r.height,
        bytes: r.bytes,
        voiceover: null,
        generatedClips: 0,
        segments: r.segments.map((s) => ({ id: s.id, picture: s.picture, audio: s.audio })),
        warnings: r.warnings,
      };
    }, { id });
  }

  /** Script or transcript → B-roll (options to choose from, or pulled files), as a background job. */
  startBroll(req: BrollRequest, opts: { allowLocalFiles: boolean }): RenderJob {
    return this.jobs.start("broll", async (_job, update) => {
      const broll = await brollPipeline(this, req, { allowLocalFiles: opts.allowLocalFiles, update });
      update({ broll, blueprintId: broll.blueprintId });
      return undefined;
    });
  }

  brollNow(req: BrollRequest, onProgress?: (m: string) => void): Promise<BrollResult> {
    return brollPipeline(this, req, { allowLocalFiles: true, update: (p) => p.message && onProgress?.(p.message) });
  }

  /** Synchronous variants for the CLI. */
  renderNow(blueprintId: string, req: RenderRequest, opts: { allowLocalFiles: boolean; outputPath: string; onProgress?: (m: string) => void }) {
    return renderPipeline(this, blueprintId, req, {
      allowLocalFiles: opts.allowLocalFiles,
      defaultOutput: opts.outputPath,
      update: (p) => p.message && opts.onProgress?.(p.message),
    });
  }

  makeNow(req: MakeVideoRequest, opts: { allowLocalFiles: boolean; outputPath: string; onProgress?: (m: string) => void }) {
    return makeVideoPipeline(this, req, {
      allowLocalFiles: opts.allowLocalFiles,
      defaultOutput: opts.outputPath,
      update: (p) => p.message && opts.onProgress?.(p.message),
    });
  }

  getRender(id: string): RenderJob {
    const job = JobQueue.isValidId(id) ? this.jobs.get(id) : undefined;
    if (!job) throw new ServiceError(`Render ${id} not found`, 404, "NOT_FOUND");
    return job;
  }

  async waitRender(id: string, timeoutMs: number): Promise<RenderJob> {
    this.getRender(id);
    return (await this.jobs.wait(id, timeoutMs))!;
  }

  /** Converts media-library errors into API errors. */
  async withMedia<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof MediaError) throw new ServiceError(err.message, err.code === "NOT_FOUND" ? 404 : 400, err.code);
      if (err instanceof VideoInputError) throw new ServiceError(err.message, 400, "INVALID_MEDIA");
      if (err instanceof ClipError || err instanceof YtDlpError) {
        const status = err.code === "NOT_FOUND" ? 404 : err.code === "INVALID_INPUT" ? 400 : err.code === "PULL_FAILED" ? 502 : 503;
        throw new ServiceError(err.message, status, err.code);
      }
      throw err;
    }
  }

  /**
   * Gemini watches a video (frames + audio). plan_edit turns raw footage into
   * a stored rough-cut blueprint with source in/out points; review_cut and
   * breakdown return structured analysis.
   */
  async analyzeVideo(input: {
    video: VideoSource;
    task: VideoTask;
    /** Where the renderer finds this footage later (media id, path or URL). Derived from `video` when omitted. */
    sourceRef?: string;
    sourceName?: string;
    settings?: ProductionSettingsInput;
    title?: string;
    instructions?: string;
    blueprintId?: string;
    sampleFps?: number;
  }): Promise<VideoAnalysisResult> {
    if (!this.planner.available || !this.planner.watch) {
      throw new ServiceError(
        "Video analysis needs GEMINI_API_KEY — Gemini is the model that watches the video. Set it in .env.local (or as a repo/host secret).",
        503,
        "AI_UNAVAILABLE",
      );
    }
    const settings = this.settings(input.settings);
    // Resolve library items, and keep uploads in the library so the cut can be rendered later.
    let video: VideoInput;
    let sourceRef = input.sourceRef;
    let sourceName = input.sourceName;
    if (input.video.kind === "media") {
      const id = input.video.id;
      const { path: file, record } = await this.withMedia(() => this.media.resolve(id, { allowLocalFiles: false }));
      video = { kind: "file", path: file, mimeType: record?.mimeType };
      sourceRef ??= id;
      sourceName ??= record?.name;
    } else {
      video = input.video;
    }
    if (!sourceRef && input.task === "plan_edit") {
      if (video.kind === "bytes") {
        const rec = await this.withMedia(() => this.media.addBuffer((video as { name?: string }).name || "footage.mp4", (video as { data: Buffer }).data, video.mimeType));
        sourceRef = rec.id;
        sourceName ??= rec.name;
      } else if (video.kind === "file") {
        const rec = await this.withMedia(() => this.media.addLocalFile((video as { path: string }).path));
        sourceRef = rec.id;
      } else if (video.kind === "url" && !isYouTubeUrl(video.url)) {
        sourceRef = video.url;
      }
    }
    const blueprintSummary = input.blueprintId
      ? this.get(input.blueprintId)
          .segments.map((s) => `${s.startSec}s-${s.endSec}s: "${s.segment}" — visual: ${s.visualConcept}`)
          .join("\n")
          .slice(0, 12_000)
      : undefined;

    let raw: unknown;
    try {
      raw = await this.planner.watch(video, input.task, settings, {
        instructions: input.instructions,
        blueprintSummary,
        sampleFps: input.sampleFps,
      });
    } catch (err) {
      if (err instanceof VideoInputError) throw new ServiceError(err.message, 400, "INVALID_VIDEO");
      if (err instanceof LlmError) throw new ServiceError(err.message, 502, "AI_FAILED");
      throw err;
    }

    if (input.task === "review_cut") return { task: "review_cut", review: raw as VideoReview };
    if (input.task === "breakdown") return { task: "breakdown", breakdown: raw as VideoBreakdown };

    const plan = raw as PlanEditResult;
    const maxOut = plan.sourceDurationSec && plan.sourceDurationSec > 0 ? plan.sourceDurationSec : Infinity;
    const segments = plan.segments
      .map((s) => ({ ...s, sourceOutSec: Math.min(s.sourceOutSec, maxOut) }))
      .filter((s) => s.sourceOutSec - s.sourceInSec >= 0.2)
      .map((s) => ({
        segment: s.segment,
        sourceInSec: s.sourceInSec,
        sourceOutSec: s.sourceOutSec,
        broll: s.broll,
        visualConcept: s.broll ? s.visualConcept || s.visibleNow : `A-roll: ${s.visibleNow || "speaker on camera"}`,
        primarySubject: s.primarySubject,
        shotType: s.shotType,
        cameraMovement: s.cameraMovement,
        transition: s.transition,
        onScreenText: s.onScreenText,
        stockQuery: s.stockQuery,
        memeReference: s.memeReference,
        generationPrompt: s.generationPrompt,
        audioVibe: s.audioVibe,
        sfx: s.sfx,
      }));
    if (segments.length === 0) throw new ServiceError("Gemini returned no usable segments for this footage.", 502, "AI_FAILED");

    const src = describeSource(video);
    if (sourceName) src.name = sourceName;
    const bp = buildBlueprint(
      { title: input.title || plan.title, overallTone: plan.overallTone, segments },
      settings,
      {
        source: "gemini_video",
        script: segments.map((s) => s.segment).join(" "),
        sourceMedia: { ...src, durationSec: plan.sourceDurationSec, ref: sourceRef },
      },
    );
    bp.qa.push(
      ...plan.removed.slice(0, 25).map((r) => ({
        level: "info" as const,
        code: "CUT_FROM_SOURCE",
        message: `Removed ${r.sourceInSec}s-${r.sourceOutSec}s of source: ${r.reason}`,
      })),
    );
    return { task: "plan_edit", blueprint: this.store.save(bp), footageSummary: plan.footageSummary, removed: plan.removed };
  }

  /** Script → timed blueprint, via Gemini or the offline heuristic planner. */
  async analyzeScript(input: {
    script: string;
    settings?: ProductionSettingsInput;
    mode?: AnalyzeMode;
    title?: string;
    save?: boolean;
  }): Promise<VideoBlueprint> {
    const settings = this.settings(input.settings);
    const mode = input.mode ?? "auto";
    const script = input.script.trim();
    let draft: BlueprintDraft;
    let source: VideoBlueprint["source"] = "heuristic";
    const extraQa: QaIssue[] = [];

    if (mode === "ai" && !this.planner.available) {
      throw new ServiceError("AI mode requested but AI planning is not configured (set GEMINI_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY or OPENROUTER_API_KEY). Use mode=heuristic, or plan the shots yourself and submit them with create_blueprint_from_segments.", 503, "AI_UNAVAILABLE");
    }

    if (mode !== "heuristic" && this.planner.available) {
      try {
        draft = await this.planner.plan(script, settings);
        source = (["openrouter", "anthropic", "openai"] as const).find((p) => p === this.planner.provider) ?? "gemini";
        const coverage = scriptCoverage(script, draft.segments.map((s) => s.segment).join(" "));
        if (coverage < 0.9) {
          extraQa.push({
            level: "warning",
            code: "SCRIPT_MISMATCH",
            message: `Segments cover ~${Math.round(coverage * 100)}% of the script's words. Review for dropped or rewritten lines.`,
          });
        }
      } catch (err) {
        if (mode === "ai") throw new ServiceError(err instanceof Error ? err.message : String(err), 502, "AI_FAILED");
        draft = heuristicDraft(script, settings, input.title);
        extraQa.push({
          level: "warning",
          code: "AI_FALLBACK",
          message: `AI planning failed (${err instanceof Error ? err.message : String(err)}); used heuristic plan instead.`,
        });
      }
    } else {
      draft = heuristicDraft(script, settings, input.title);
    }

    if (input.title) draft = { ...draft, title: input.title };
    const bp = buildBlueprint(draft, settings, { source, script });
    bp.qa.unshift(...extraQa);
    return input.save === false ? bp : this.store.save(bp);
  }

  /** Agent-supplied segments (bring-your-own-LLM) → timed blueprint. */
  createFromDraft(input: { draft: unknown; settings?: ProductionSettingsInput; script?: string }): VideoBlueprint {
    const draft = BlueprintDraftSchema.parse(input.draft);
    const bp = buildBlueprint(draft, this.settings(input.settings), { source: "agent", script: input.script });
    return this.store.save(bp);
  }

  /** Accepts a v2 blueprint JSON or a legacy v1 {title, overallTone, segments[]} object. */
  importBlueprint(raw: unknown, settings?: ProductionSettingsInput): VideoBlueprint {
    const v2 = VideoBlueprintSchema.safeParse(raw);
    if (v2.success) {
      const bp = buildBlueprint(
        { title: v2.data.title, overallTone: v2.data.overallTone, segments: v2.data.segments.map(segmentToDraft) },
        this.settings({ ...v2.data.settings, ...settings }),
        { source: "import", script: v2.data.script, sourceMedia: v2.data.sourceMedia },
      );
      return this.store.save(bp);
    }
    const draft = BlueprintDraftSchema.safeParse(raw);
    if (!draft.success) {
      throw new ServiceError(`Not a recognizable blueprint: ${draft.error.issues[0]?.message}`, 400, "INVALID_BLUEPRINT");
    }
    return this.store.save(buildBlueprint(draft.data, this.settings(settings), { source: "import" }));
  }

  get(id: string): VideoBlueprint {
    const bp = this.store.get(id);
    if (!bp) throw new ServiceError(`Blueprint ${id} not found`, 404, "NOT_FOUND");
    return bp;
  }

  list(limit?: number) {
    return this.store.list(limit);
  }

  delete(id: string) {
    if (!this.store.delete(id)) throw new ServiceError(`Blueprint ${id} not found`, 404, "NOT_FOUND");
  }

  editSegments(id: string, operations: SegmentOperation[], expectedRevision?: number): VideoBlueprint {
    let bp = this.get(id);
    this.checkRevision(bp, expectedRevision);
    const startRevision = bp.revision;
    for (const op of operations) {
      try {
        bp = applySegmentOperation(bp, op);
      } catch (err) {
        throw new ServiceError(err instanceof Error ? err.message : String(err), 400, "INVALID_OPERATION");
      }
    }
    // Count a batch as a single revision.
    bp = { ...bp, revision: startRevision + 1 };
    return this.store.save(bp);
  }

  retime(id: string, settings: ProductionSettingsInput, expectedRevision?: number): VideoBlueprint {
    const bp = this.get(id);
    this.checkRevision(bp, expectedRevision);
    return this.store.save(retimeBlueprint(bp, settings));
  }

  export(id: string, format: ExportFormat, opts?: NleExportOptions) {
    return exportBlueprint(this.get(id), format, opts);
  }

  private settings(input?: ProductionSettingsInput) {
    try {
      return resolveSettings(input);
    } catch (err) {
      throw new ServiceError(err instanceof Error ? err.message : String(err), 400, "INVALID_SETTINGS");
    }
  }

  private checkRevision(bp: VideoBlueprint, expected?: number) {
    if (expected !== undefined && expected !== bp.revision) {
      throw new ServiceError(
        `Revision conflict: blueprint is at revision ${bp.revision}, expected ${expected}. Re-fetch and retry.`,
        409,
        "REVISION_CONFLICT",
      );
    }
  }
}

/** Fraction of the script's words that appear (in order-insensitive bag terms) in the segments. */
export function scriptCoverage(script: string, segmentsText: string): number {
  const words = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const source = words(script);
  if (source.length === 0) return 1;
  const bag = new Map<string, number>();
  for (const w of words(segmentsText)) bag.set(w, (bag.get(w) ?? 0) + 1);
  let hit = 0;
  for (const w of source) {
    const n = bag.get(w) ?? 0;
    if (n > 0) {
      hit++;
      bag.set(w, n - 1);
    }
  }
  return hit / source.length;
}
