/**
 * Shared, framework-agnostic data model for Video Architect.
 *
 * These zod schemas are the single source of truth used by:
 *  - the web UI (validation of imported/received blueprints)
 *  - the REST API (request/response validation + OpenAPI)
 *  - the MCP server (tool input schemas)
 */
import { z } from "zod";

export const SUPPORTED_FPS = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60] as const;
export const ASPECT_RATIOS = ["16:9", "9:16", "1:1", "4:5", "21:9"] as const;
export const PLATFORMS = ["youtube", "youtube_shorts", "tiktok", "instagram_reels", "x", "linkedin", "generic"] as const;
export const GENERATIVE_MODELS = ["veo-3.1", "sora-2", "kling-2.5", "runway-gen-4", "minimax-h3", "seedance-2", "generic"] as const;

export const FpsSchema = z
  .number()
  .refine((v) => SUPPORTED_FPS.some((f) => Math.abs(f - v) < 0.001), {
    message: `fps must be one of ${SUPPORTED_FPS.join(", ")}`,
  });

export const ProductionSettingsSchema = z.object({
  fps: FpsSchema.default(24).describe("Timeline frame rate. NTSC rates (23.976, 29.97, 59.94) are supported."),
  aspectRatio: z.enum(ASPECT_RATIOS).default("16:9").describe("Output frame shape."),
  platform: z.enum(PLATFORMS).default("generic").describe("Primary distribution platform; tunes pacing and hook advice."),
  wordsPerMinute: z.number().min(80).max(260).default(165).describe("Narration speed used to time segments."),
  segmentMinSec: z.number().min(0.5).max(10).default(2).describe("Shortest allowed visual segment (seconds)."),
  segmentMaxSec: z.number().min(1).max(30).default(4).describe("Longest preferred visual segment (seconds)."),
  hookMinSec: z.number().min(1).max(10).default(3).describe("Shortest hook: the opening hook section runs at least this long."),
  hookMaxSec: z.number().min(1).max(15).default(5).describe("Longest hook: the hook must land within this many seconds."),
  targetDurationSec: z.number().min(1).max(3600).optional().describe("Optional target runtime; segments are scaled to fit."),
  generativeModel: z.enum(GENERATIVE_MODELS).default("veo-3.1").describe("Which text-to-video model the prompts are written for."),
});
export type ProductionSettings = z.infer<typeof ProductionSettingsSchema>;
export type ProductionSettingsInput = z.input<typeof ProductionSettingsSchema>;

/**
 * Settings as callers send them: every field optional and NO defaults filled in.
 * (`ProductionSettingsSchema.partial()` still applies defaults, which would hide what
 * the caller left out: a platform couldn't choose the aspect ratio, and changing one
 * setting would reset the rest.)
 */
export const SettingsPatchSchema = z.object(
  Object.fromEntries(
    Object.entries(ProductionSettingsSchema.shape).map(([key, field]) => {
      const bare = (field instanceof z.ZodDefault ? field.removeDefault() : field) as z.ZodType;
      return [key, bare.optional().describe(field.description ?? key)];
    }),
  ),
) as unknown as z.ZodType<Partial<ProductionSettings>>;

export const SearchLinksSchema = z.object({
  youtube: z.string(),
  movieClips: z.string(),
  tiktok: z.string(),
  giphy: z.string(),
  pexels: z.string(),
  pixabay: z.string(),
});
export type SearchLinks = z.infer<typeof SearchLinksSchema>;

/**
 * Segment as supplied by an LLM (Gemini, or an external agent via MCP/REST).
 * Only `segment` (the narration text) is strictly required; everything else
 * is filled in with sensible defaults during normalization.
 */
export const SegmentDraftSchema = z.object({
  segment: z.string().min(1).describe("Narration / script text spoken during this shot."),
  visualConcept: z.string().optional().describe("What the viewer sees."),
  primarySubject: z.string().optional().describe("Main subject of the shot (short)."),
  shotType: z.string().optional().describe("e.g. extreme close-up, wide, POV, screen recording."),
  cameraMovement: z.string().optional().describe("e.g. slow push-in, whip pan, static."),
  transition: z.string().optional().describe("Transition INTO this shot, e.g. hard cut, whip, match cut."),
  onScreenText: z.string().optional().describe("Kinetic text / lower third shown on screen."),
  stockQuery: z.array(z.string()).optional().describe("Search queries for stock/B-roll."),
  memeReference: z.string().optional().describe("Reaction/meme/viral clip idea."),
  generationPrompt: z.string().optional().describe("Text-to-video prompt to generate this shot."),
  negativePrompt: z.string().optional().describe("Things the generator should avoid."),
  audioVibe: z.string().optional().describe("Music/sound-bite direction."),
  sfx: z.string().optional().describe("Sound effect cue (whoosh, riser, impact...)."),
  durationSec: z.number().positive().max(60).optional().describe("Explicit duration; overrides narration-based timing."),
  sourceInSec: z.number().nonnegative().optional().describe("A-roll: start of this segment in the source footage (seconds)."),
  sourceOutSec: z.number().positive().optional().describe("A-roll: end of this segment in the source footage (seconds)."),
  broll: z.boolean().optional().describe("Whether this segment needs a B-roll / generated visual (default true)."),
  media: z
    .string()
    .max(2000)
    .optional()
    .describe("B-roll for this shot when rendering: a media id (med_...), a local file path (CLI/stdio only) or an https URL. Video or image."),
  /** Legacy field from v1 of the app. Mapped to generationPrompt. */
  veoPrompt: z.string().optional(),
});
export type SegmentDraft = z.infer<typeof SegmentDraftSchema>;

export const AssetSegmentSchema = z.object({
  id: z.string(),
  index: z.number().int().nonnegative(),
  isHook: z.boolean(),
  segment: z.string(),
  visualConcept: z.string(),
  primarySubject: z.string(),
  shotType: z.string(),
  cameraMovement: z.string(),
  transition: z.string(),
  onScreenText: z.string(),
  stockQuery: z.array(z.string()),
  memeReference: z.string(),
  generationPrompt: z.string(),
  negativePrompt: z.string(),
  audioVibe: z.string(),
  sfx: z.string(),
  wordCount: z.number().int().nonnegative(),
  startFrame: z.number().int().nonnegative(),
  endFrame: z.number().int().nonnegative(),
  durationFrames: z.number().int().positive(),
  startSec: z.number().nonnegative(),
  endSec: z.number().nonnegative(),
  durationSec: z.number().positive(),
  /** A-roll source range in the original footage, when the blueprint came from video. */
  sourceInSec: z.number().nonnegative().nullable().default(null),
  sourceOutSec: z.number().positive().nullable().default(null),
  /** Whether a B-roll / generated visual is placed over this segment. */
  broll: z.boolean().default(true),
  /** Attached B-roll media (media id, local path or https URL) used by the renderer. */
  media: z.string().nullable().default(null),
  /** True when the duration was set explicitly and is kept across re-timing. */
  durationLocked: z.boolean(),
  /** HH:MM:SS:FF (non-drop-frame) */
  timestamp: z.string(),
  endTimestamp: z.string(),
  searchLinks: SearchLinksSchema,
});
export type AssetSegment = z.infer<typeof AssetSegmentSchema>;

export const QaIssueSchema = z.object({
  level: z.enum(["info", "warning", "error"]),
  segmentId: z.string().optional(),
  code: z.string(),
  message: z.string(),
});
export type QaIssue = z.infer<typeof QaIssueSchema>;

export const SourceMediaSchema = z.object({
  name: z.string().describe("File name used for the A-roll media in timeline exports, e.g. interview.mp4"),
  url: z.string().optional().describe("Where the footage came from (YouTube/https URL)."),
  durationSec: z.number().nonnegative().optional(),
  ref: z
    .string()
    .optional()
    .describe("Where the renderer reads the footage: a media id (med_...), local path or https URL."),
});
export type SourceMedia = z.infer<typeof SourceMediaSchema>;

export const VideoBlueprintSchema = z.object({
  schemaVersion: z.literal(2),
  id: z.string(),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
  source: z.enum(["gemini", "openrouter", "anthropic", "openai", "gemini_video", "heuristic", "agent", "import"]),
  title: z.string(),
  overallTone: z.string(),
  script: z.string(),
  settings: ProductionSettingsSchema,
  sourceMedia: SourceMediaSchema.optional(),
  totalFrames: z.number().int().nonnegative(),
  totalDurationSec: z.number().nonnegative(),
  segments: z.array(AssetSegmentSchema),
  qa: z.array(QaIssueSchema),
});
export type VideoBlueprint = z.infer<typeof VideoBlueprintSchema>;

/** Draft blueprint: what an LLM or agent produces before timing/normalization. */
export const BlueprintDraftSchema = z.object({
  title: z.string().min(1).max(200),
  overallTone: z.string().max(500).default(""),
  segments: z.array(SegmentDraftSchema).min(1).max(500),
});
export type BlueprintDraft = z.input<typeof BlueprintDraftSchema>;

/** Editable fields of a segment (used by update_segment). */
export const SegmentPatchSchema = SegmentDraftSchema.partial()
  .omit({ veoPrompt: true })
  .extend({
    durationSec: z
      .number()
      .positive()
      .max(60)
      .nullable()
      .optional()
      .describe("Lock an explicit duration in seconds, or null to unlock and re-time from narration."),
    media: z.string().max(2000).nullable().optional().describe("Attach B-roll media (media id, path or https URL), or null to detach."),
  });
export type SegmentPatch = z.infer<typeof SegmentPatchSchema>;

export const SegmentOperationSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("update"),
    segmentId: z.string().describe("Segment to change"),
    patch: SegmentPatchSchema,
  }),
  z.object({
    op: z.literal("insert"),
    afterSegmentId: z.string().nullable().optional().describe("Insert after this segment; omit/null to insert at the start"),
    segment: SegmentDraftSchema,
  }),
  z.object({ op: z.literal("delete"), segmentId: z.string() }),
  z.object({ op: z.literal("move"), segmentId: z.string(), toIndex: z.number().int().min(0) }),
  z.object({
    op: z.literal("split"),
    segmentId: z.string(),
    atText: z.string().min(1).describe("Exact text where the second half begins"),
  }),
]);
export type SegmentOperation = z.infer<typeof SegmentOperationSchema>;

export const EXPORT_FORMATS = [
  "json",
  "edl",
  "fcp7xml",
  "fcpxml",
  "otio",
  "srt",
  "vtt",
  "csv",
  "markdown",
  "generation_jsonl",
] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
export const ExportFormatSchema = z.enum(EXPORT_FORMATS);

export const MAX_SCRIPT_CHARS = 50_000;
export const ScriptSchema = z
  .string()
  .min(1, "Script is empty")
  .max(MAX_SCRIPT_CHARS, `Script exceeds ${MAX_SCRIPT_CHARS} characters`);

// ------------------------------------------------------------ video analysis

export const VIDEO_TASKS = ["plan_edit", "review_cut", "breakdown"] as const;
export const VideoTaskSchema = z
  .enum(VIDEO_TASKS)
  .describe(
    "plan_edit: watch raw footage/A-roll and produce a rough-cut blueprint with source in/out points; " +
      "review_cut: critique an edited video (hook, pacing, retention risks) with timestamped fixes; " +
      "breakdown: reverse-engineer a reference video's structure (shots, hook technique, text, audio) to emulate it.",
  );
export type VideoTask = z.infer<typeof VideoTaskSchema>;

export const VideoReviewSchema = z.object({
  summary: z.string(),
  overallScore: z.number().min(0).max(10),
  hook: z.object({
    score: z.number().min(0).max(10),
    endsAtSec: z.number().nonnegative(),
    technique: z.string(),
    notes: z.string(),
  }),
  pacing: z.object({
    averageShotSec: z.number().nonnegative(),
    notes: z.string(),
  }),
  issues: z.array(
    z.object({
      atSec: z.number().nonnegative(),
      endSec: z.number().nonnegative().optional(),
      severity: z.enum(["low", "medium", "high"]),
      category: z.string(),
      note: z.string(),
      fix: z.string(),
    }),
  ),
  strengths: z.array(z.string()),
});
export type VideoReview = z.infer<typeof VideoReviewSchema>;

export const VideoBreakdownSchema = z.object({
  summary: z.string(),
  durationSec: z.number().nonnegative(),
  hook: z.object({ endsAtSec: z.number().nonnegative(), technique: z.string(), whyItWorks: z.string() }),
  averageShotSec: z.number().nonnegative(),
  shots: z.array(
    z.object({
      startSec: z.number().nonnegative(),
      endSec: z.number().nonnegative(),
      description: z.string(),
      shotType: z.string(),
      onScreenText: z.string(),
      audio: z.string(),
    }),
  ),
  styleNotes: z.array(z.string()),
  replicationTips: z.array(z.string()),
});
export type VideoBreakdown = z.infer<typeof VideoBreakdownSchema>;
