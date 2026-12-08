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
} from "../src/core";
import type { Planner } from "./gemini";
import { BlueprintStore } from "./store";

export type AnalyzeMode = "auto" | "ai" | "heuristic";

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
    return {
      aiPlanner: this.planner.available ? { provider: "gemini", model: this.planner.model } : null,
      modes: this.planner.available ? ["auto", "ai", "heuristic"] : ["auto", "heuristic"],
    };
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
        { source: "import", script: v2.data.script },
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
