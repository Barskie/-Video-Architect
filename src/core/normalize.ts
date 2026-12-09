import {
  BlueprintDraftSchema,
  ProductionSettingsSchema,
  SegmentDraftSchema,
  SegmentPatchSchema,
  VideoBlueprintSchema,
  type AssetSegment,
  type BlueprintDraft,
  type ProductionSettings,
  type ProductionSettingsInput,
  type QaIssue,
  type SegmentDraft,
  type SegmentOperation,
  type SourceMedia,
  type VideoBlueprint,
} from "./schema";
import { buildSearchLinks } from "./searchLinks";
import { frameRate, framesToSeconds, framesToTimecode, secondsToFrames } from "./timecode";
import { extractKeywords, wordCount } from "./text";

export const DEFAULT_NEGATIVE_PROMPT = "watermark, captions, logos, text artifacts, distorted anatomy, extra limbs, flicker";

type DraftWithId = SegmentDraft & { id?: string };

export interface BuildOptions {
  source: VideoBlueprint["source"];
  script?: string;
  id?: string;
  revision?: number;
  createdAt?: string;
  sourceMedia?: SourceMedia;
}

/** Platforms that are vertical-first: their aspect ratio defaults to 9:16 unless one is given. */
const VERTICAL_PLATFORMS = new Set(["tiktok", "youtube_shorts", "instagram_reels"]);

export function resolveSettings(input?: ProductionSettingsInput | ProductionSettings): ProductionSettings {
  const raw = input ?? {};
  const settings = ProductionSettingsSchema.parse(
    raw.aspectRatio === undefined && raw.platform && VERTICAL_PLATFORMS.has(raw.platform) ? { ...raw, aspectRatio: "9:16" } : raw,
  );
  if (settings.segmentMinSec > settings.segmentMaxSec) {
    throw new Error("segmentMinSec cannot be greater than segmentMaxSec");
  }
  if (settings.hookMinSec > settings.hookMaxSec) {
    throw new Error("hookMinSec cannot be greater than hookMaxSec");
  }
  return settings;
}

export function newId(prefix: string): string {
  const raw =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().replace(/-/g, "")
      : Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `${prefix}_${raw.slice(0, 16)}`;
}

/**
 * Turns a loosely-structured draft (from Gemini, an external agent, or the
 * heuristic planner) into a fully timed, validated, frame-accurate blueprint.
 */
export function buildBlueprint(
  draftInput: BlueprintDraft & { segments: DraftWithId[] },
  settingsInput: ProductionSettingsInput | ProductionSettings | undefined,
  options: BuildOptions,
): VideoBlueprint {
  const draft = BlueprintDraftSchema.parse(draftInput);
  const ids = (draftInput.segments as DraftWithId[]).map((s) => s.id);
  const settings = resolveSettings(settingsInput);
  const rate = frameRate(settings.fps);
  const qa: QaIssue[] = [];

  // 1. Desired duration per segment (seconds).
  const desired = draft.segments.map((seg, i) => {
    if (seg.sourceInSec !== undefined && seg.sourceOutSec !== undefined) {
      if (seg.sourceOutSec > seg.sourceInSec) return { sec: seg.sourceOutSec - seg.sourceInSec, fixed: true };
      qa.push({
        level: "error",
        segmentId: ids[i],
        code: "INVALID_SOURCE_RANGE",
        message: `Segment ${i + 1} has sourceOutSec <= sourceInSec; source range ignored.`,
      });
    }
    if (seg.durationSec) return { sec: seg.durationSec, fixed: true };
    const narration = (wordCount(seg.segment) / settings.wordsPerMinute) * 60;
    return { sec: Math.max(settings.segmentMinSec, narration), fixed: false };
  });

  // 2. Optional fit-to-target scaling (only flexible segments are scaled).
  if (settings.targetDurationSec) {
    const fixedTotal = desired.filter((d) => d.fixed).reduce((a, d) => a + d.sec, 0);
    const flexTotal = desired.filter((d) => !d.fixed).reduce((a, d) => a + d.sec, 0);
    const remaining = settings.targetDurationSec - fixedTotal;
    if (flexTotal > 0 && remaining > 0) {
      const factor = remaining / flexTotal;
      desired.forEach((d) => {
        if (!d.fixed) d.sec *= factor;
      });
      if (factor < 0.8) {
        qa.push({
          level: "warning",
          code: "PACE_TOO_FAST",
          message: `Fitting to ${settings.targetDurationSec}s compresses narration by ${Math.round((1 - factor) * 100)}%. Trim the script or raise targetDurationSec.`,
        });
      }
    } else if (remaining <= 0) {
      qa.push({
        level: "error",
        code: "TARGET_UNREACHABLE",
        message: `Fixed-duration segments alone exceed targetDurationSec (${settings.targetDurationSec}s).`,
      });
    }
  }

  // 3. Snap to frames and lay out sequentially.
  let cursor = 0;
  const segments: AssetSegment[] = draft.segments.map((seg, index) => {
    const durationFrames = Math.max(1, secondsToFrames(desired[index].sec, rate));
    const startFrame = cursor;
    const endFrame = cursor + durationFrames;
    cursor = endFrame;

    const keywords = extractKeywords(seg.segment, 4);
    const primarySubject = clean(seg.primarySubject) || keywords.slice(0, 2).join(" ") || "subject";
    const visualConcept = clean(seg.visualConcept) || seg.segment;
    const stockQuery = (seg.stockQuery ?? []).map(clean).filter(Boolean);
    if (stockQuery.length === 0) stockQuery.push(keywords.slice(0, 3).join(" ") || primarySubject);
    const memeReference = clean(seg.memeReference);
    const shotType = clean(seg.shotType) || (index === 0 ? "extreme close-up" : "medium shot");
    const cameraMovement = clean(seg.cameraMovement) || (index === 0 ? "fast push-in" : "subtle handheld drift");
    const generationPrompt =
      clean(seg.generationPrompt) ||
      clean(seg.veoPrompt) ||
      defaultPrompt({ visualConcept, shotType, cameraMovement, settings, durationSec: desired[index].sec });

    const id = ids[index] || `seg_${(index + 1).toString().padStart(3, "0")}`;
    const durationSec = framesToSeconds(durationFrames, rate);
    const hasSource =
      seg.sourceInSec !== undefined && seg.sourceOutSec !== undefined && seg.sourceOutSec > seg.sourceInSec;

    return {
      id,
      index,
      isHook: false, // assigned below once the hook window is known
      segment: seg.segment.trim(),
      visualConcept,
      primarySubject,
      shotType,
      cameraMovement,
      transition: clean(seg.transition) || (index === 0 ? "cold open" : "hard cut"),
      onScreenText: clean(seg.onScreenText),
      stockQuery,
      memeReference,
      generationPrompt,
      negativePrompt: clean(seg.negativePrompt) || DEFAULT_NEGATIVE_PROMPT,
      audioVibe: clean(seg.audioVibe),
      sfx: clean(seg.sfx),
      wordCount: wordCount(seg.segment),
      startFrame,
      endFrame,
      durationFrames,
      startSec: framesToSeconds(startFrame, rate),
      endSec: framesToSeconds(endFrame, rate),
      durationSec,
      durationLocked: Boolean(seg.durationSec) || hasSource,
      sourceInSec: hasSource ? round3(seg.sourceInSec!) : null,
      sourceOutSec: hasSource ? round3(seg.sourceOutSec!) : null,
      broll: seg.broll ?? true,
      media: seg.media ?? null,
      timestamp: framesToTimecode(startFrame, rate),
      endTimestamp: framesToTimecode(endFrame, rate),
      searchLinks: buildSearchLinks({ stockQuery, primarySubject, memeReference }),
    };
  });

  // 4. Hook window: the opening section lasting hookMinSec–hookMaxSec. It may
  //    span several quick cuts; every segment inside it is flagged isHook.
  const TOL = 0.05;
  let hookEnd = segments.findIndex((s) => s.endSec >= settings.hookMinSec - TOL);
  if (hookEnd === -1) hookEnd = segments.length - 1;
  segments.forEach((s, i) => {
    s.isHook = i <= hookEnd;
  });
  const hookLast = segments[hookEnd];
  if (hookLast && hookLast.endSec > settings.hookMaxSec + TOL) {
    qa.push({
      level: "warning",
      segmentId: hookLast.id,
      code: "HOOK_TOO_LONG",
      message: `Hook section ends at ${hookLast.endSec}s; it should land within ${settings.hookMinSec}-${settings.hookMaxSec}s. Tighten the opening line or split it into faster cuts.`,
    });
  }
  segments.forEach((s, i) => {
    // Hook shots may run up to hookMaxSec; locked/source-timed shots are deliberate.
    const limit = s.isHook ? Math.max(settings.segmentMaxSec, settings.hookMaxSec) : settings.segmentMaxSec;
    if (!s.durationLocked && s.durationSec > limit + TOL) {
      qa.push({
        level: "warning",
        segmentId: s.id,
        code: "SEGMENT_TOO_LONG",
        message: `Segment ${i + 1} runs ${s.durationSec}s (max ${limit}s). Split it for a faster visual swap.`,
      });
    }
  });
  const seen = new Set<string>();
  segments.forEach((s) => {
    if (seen.has(s.id)) {
      qa.push({ level: "error", segmentId: s.id, code: "DUPLICATE_ID", message: `Duplicate segment id ${s.id}` });
    }
    seen.add(s.id);
  });
  segments.forEach((s, i) => {
    const prev = segments[i - 1];
    if (prev && prev.stockQuery[0].toLowerCase() === s.stockQuery[0].toLowerCase()) {
      qa.push({
        level: "info",
        segmentId: s.id,
        code: "REPEATED_VISUAL",
        message: `Segment ${i + 1} reuses the previous stock query "${s.stockQuery[0]}". Consider a visual swap.`,
      });
    }
  });

  const now = new Date().toISOString();
  return VideoBlueprintSchema.parse({
    schemaVersion: 2,
    id: options.id ?? newId("bp"),
    revision: options.revision ?? 1,
    createdAt: options.createdAt ?? now,
    updatedAt: now,
    source: options.source,
    title: draft.title.trim(),
    overallTone: draft.overallTone.trim(),
    script: options.script ?? segments.map((s) => s.segment).join(" "),
    settings,
    sourceMedia: options.sourceMedia,
    totalFrames: cursor,
    totalDurationSec: framesToSeconds(cursor, rate),
    segments,
    qa,
  });
}

/** Converts a normalized segment back into an editable draft (keeps its id). */
export function segmentToDraft(seg: AssetSegment): DraftWithId {
  return {
    id: seg.id,
    segment: seg.segment,
    visualConcept: seg.visualConcept,
    primarySubject: seg.primarySubject,
    shotType: seg.shotType,
    cameraMovement: seg.cameraMovement,
    transition: seg.transition,
    onScreenText: seg.onScreenText,
    stockQuery: seg.stockQuery,
    memeReference: seg.memeReference,
    generationPrompt: seg.generationPrompt,
    negativePrompt: seg.negativePrompt,
    audioVibe: seg.audioVibe,
    sfx: seg.sfx,
    durationSec: seg.durationLocked && seg.sourceInSec === null ? seg.durationSec : undefined,
    sourceInSec: seg.sourceInSec ?? undefined,
    sourceOutSec: seg.sourceOutSec ?? undefined,
    broll: seg.broll,
    media: seg.media ?? undefined,
  };
}

/** Re-times an existing blueprint with new settings, preserving segment ids and content. */
export function retimeBlueprint(bp: VideoBlueprint, settingsPatch: ProductionSettingsInput): VideoBlueprint {
  const settings = resolveSettings({ ...bp.settings, ...settingsPatch });
  return buildBlueprint(
    { title: bp.title, overallTone: bp.overallTone, segments: bp.segments.map((s) => segmentToDraft(s)) },
    settings,
    {
      source: bp.source,
      script: bp.script,
      id: bp.id,
      revision: bp.revision + 1,
      createdAt: bp.createdAt,
      sourceMedia: bp.sourceMedia,
    },
  );
}

/**
 * Applies an edit to a blueprint and re-lays out the timeline. Locked
 * durations are preserved; other segments are re-timed from narration.
 */
export function applySegmentOperation(bp: VideoBlueprint, operation: SegmentOperation): VideoBlueprint {
  const drafts: DraftWithId[] = bp.segments.map((s) => segmentToDraft(s));
  const indexOf = (id: string) => {
    const i = drafts.findIndex((d) => d.id === id);
    if (i === -1) throw new Error(`Segment ${id} not found`);
    return i;
  };
  const nextId = () => newId("seg");

  switch (operation.op) {
    case "update": {
      const i = indexOf(operation.segmentId);
      const { durationSec, media, ...rest } = SegmentPatchSchema.parse(operation.patch);
      drafts[i] = { ...drafts[i], ...stripUndefined(rest) };
      if (media === null) drafts[i].media = undefined;
      else if (media !== undefined) drafts[i].media = media;
      if (durationSec === null) drafts[i].durationSec = undefined;
      else if (durationSec !== undefined) drafts[i].durationSec = durationSec;
      break;
    }
    case "insert": {
      const seg = SegmentDraftSchema.parse(operation.segment);
      const at = operation.afterSegmentId ? indexOf(operation.afterSegmentId) + 1 : 0;
      drafts.splice(at, 0, { ...seg, id: nextId() });
      break;
    }
    case "delete": {
      if (drafts.length === 1) throw new Error("Cannot delete the only segment");
      drafts.splice(indexOf(operation.segmentId), 1);
      break;
    }
    case "move": {
      const from = indexOf(operation.segmentId);
      const [item] = drafts.splice(from, 1);
      const to = Math.max(0, Math.min(drafts.length, Math.floor(operation.toIndex)));
      drafts.splice(to, 0, item);
      break;
    }
    case "split": {
      const i = indexOf(operation.segmentId);
      const text = drafts[i].segment;
      const pos = text.indexOf(operation.atText);
      if (pos <= 0) throw new Error(`atText must occur inside segment ${operation.segmentId} after its first character`);
      const first = text.slice(0, pos).trim();
      const second = text.slice(pos).trim();
      const { sourceInSec: inSec, sourceOutSec: outSec } = drafts[i];
      let mid: number | undefined;
      if (inSec !== undefined && outSec !== undefined) {
        const w1 = wordCount(first);
        const w2 = wordCount(second);
        mid = round3(inSec + ((outSec - inSec) * w1) / Math.max(1, w1 + w2));
      }
      drafts.splice(i, 1, { ...drafts[i], segment: first, durationSec: undefined, sourceOutSec: mid ?? outSec }, {
        ...drafts[i],
        id: nextId(),
        segment: second,
        durationSec: undefined,
        generationPrompt: undefined,
        media: undefined,
        sourceInSec: mid ?? inSec,
      });
      break;
    }
  }

  return buildBlueprint({ title: bp.title, overallTone: bp.overallTone, segments: drafts }, bp.settings, {
    source: bp.source,
    script: bp.script,
    id: bp.id,
    revision: bp.revision + 1,
    createdAt: bp.createdAt,
    sourceMedia: bp.sourceMedia,
  });
}

function defaultPrompt(args: {
  visualConcept: string;
  shotType: string;
  cameraMovement: string;
  settings: ProductionSettings;
  durationSec: number;
}): string {
  const secs = Math.max(1, Math.round(args.durationSec));
  return `${capitalize(args.shotType)}, ${args.cameraMovement}: ${args.visualConcept}. Cinematic lighting, shallow depth of field, ${args.settings.aspectRatio} frame, ${secs}s, photoreal, no on-screen text.`;
}

function clean(value: string | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
