import {
  BlueprintDraftSchema,
  ProductionSettingsSchema,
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
import { LlmError, type Planner } from "./gemini";
import { VideoInputError, describeSource, type PlanEditResult, type VideoInput } from "./video";
import { BlueprintStore } from "./store";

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
  constructor(
    readonly store: BlueprintStore,
    readonly planner: Planner,
  ) {}

  capabilities() {
    const video = this.planner.available && Boolean(this.planner.watch);
    return {
      aiPlanner: this.planner.available ? { provider: "gemini", model: this.planner.model } : null,
      modes: this.planner.available ? ["auto", "ai", "heuristic"] : ["auto", "heuristic"],
      videoUnderstanding: video
        ? { provider: "gemini", model: this.planner.videoModel ?? this.planner.model, tasks: ["plan_edit", "review_cut", "breakdown"] }
        : null,
      notes: this.planner.available
        ? undefined
        : "GEMINI_API_KEY is not set: AI script planning and all video watching are disabled. Heuristic planning and agent-supplied segments still work.",
    };
  }

  /**
   * Gemini watches a video (frames + audio). plan_edit turns raw footage into
   * a stored rough-cut blueprint with source in/out points; review_cut and
   * breakdown return structured analysis.
   */
  async analyzeVideo(input: {
    video: VideoInput;
    task: VideoTask;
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
    const blueprintSummary = input.blueprintId
      ? this.get(input.blueprintId)
          .segments.map((s) => `${s.startSec}s-${s.endSec}s: "${s.segment}" — visual: ${s.visualConcept}`)
          .join("\n")
          .slice(0, 12_000)
      : undefined;

    let raw: unknown;
    try {
      raw = await this.planner.watch(input.video, input.task, settings, {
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

    const src = describeSource(input.video);
    const bp = buildBlueprint(
      { title: input.title || plan.title, overallTone: plan.overallTone, segments },
      settings,
      {
        source: "gemini_video",
        script: segments.map((s) => s.segment).join(" "),
        sourceMedia: { ...src, durationSec: plan.sourceDurationSec },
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
      throw new ServiceError("AI mode requested but GEMINI_API_KEY is not configured. Use mode=heuristic or submit segments directly.", 503, "AI_UNAVAILABLE");
    }

    if (mode !== "heuristic" && this.planner.available) {
      try {
        draft = await this.planner.plan(script, settings);
        source = "gemini";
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
      return resolveSettings(ProductionSettingsSchema.parse(input ?? {}));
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
