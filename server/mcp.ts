import fs from "node:fs";
import path from "node:path";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  EXPORT_FORMATS,
  EXPORT_FORMAT_INFO,
  ExportFormatSchema,
  ProductionSettingsSchema, SettingsPatchSchema,
  ScriptSchema,
  SegmentDraftSchema,
  SegmentOperationSchema,
  VideoTaskSchema,
  type VideoBlueprint,
} from "../src/core";
import { APP_NAME, APP_VERSION, agentGuide } from "./guide";
import type { RenderJob } from "./jobs";
import { BrollRequestSchema } from "./broll";
import { CLIP_SOURCES } from "./clips";
import { pool } from "./generators";
import { isMediaId } from "./media";
import { MakeVideoSchema, RenderRequestSchema } from "./pipeline";
import { segmentsMissingVisuals } from "./render";
import { ArchitectService, ServiceError } from "./service";
import { VideoInputError, parseVideoInput } from "./video";

const SettingsInput = SettingsPatchSchema.optional().describe(
  "Production settings (all optional): fps, aspectRatio, platform, wordsPerMinute, segmentMinSec, segmentMaxSec, hookMaxSec, targetDurationSec, generativeModel.",
);
const BlueprintId = z.string().describe("Blueprint id, e.g. bp_1a2b3c4d5e6f7a8b");
const ExpectedRevision = z
  .number()
  .int()
  .positive()
  .optional()
  .describe("Optimistic concurrency guard: fail with a conflict if the blueprint has moved past this revision.");

/** Compact view that keeps agent context small. */
export function summarize(bp: VideoBlueprint) {
  return {
    id: bp.id,
    revision: bp.revision,
    title: bp.title,
    overallTone: bp.overallTone,
    source: bp.source,
    settings: bp.settings,
    sourceMedia: bp.sourceMedia,
    totalDurationSec: bp.totalDurationSec,
    segmentCount: bp.segments.length,
    qa: bp.qa,
    segments: bp.segments.map((s) => ({
      id: s.id,
      timestamp: s.timestamp,
      durationSec: s.durationSec,
      durationLocked: s.durationLocked,
      isHook: s.isHook,
      ...(s.sourceInSec !== null ? { sourceInSec: s.sourceInSec, sourceOutSec: s.sourceOutSec, broll: s.broll } : {}),
      segment: s.segment,
      visualConcept: s.visualConcept,
      shotType: s.shotType,
      stockQuery: s.stockQuery,
      generationPrompt: s.generationPrompt,
      ...(s.media ? { media: s.media } : {}),
    })),
  };
}

/** Render job as shown to agents: a download URL, plus the local path when the agent shares this machine. */
export function renderView(job: RenderJob, baseUrl: string, local: boolean) {
  const { result, ...rest } = job;
  const done = job.status === "done" && result;
  return {
    ...rest,
    ...(done
      ? {
          video: {
            ...(local ? { path: result.path } : {}),
            downloadUrl: `${baseUrl}/renders/${job.id}.mp4`,
            durationSec: result.durationSec,
            width: result.width,
            height: result.height,
            bytes: result.bytes,
          },
          blueprintId: result.blueprintId,
          blueprintRevision: result.blueprintRevision,
          voiceover: result.voiceover,
          generatedClips: result.generatedClips,
          ...(result.foundClips ? { foundClips: result.foundClips } : {}),
          ...(local && result.kit ? { kit: result.kit } : {}),
          ...(result.generator ? { generator: result.generator } : {}),
          shots: result.segments,
          warnings: result.warnings,
        }
      : {}),
    ...(job.status === "queued" || job.status === "running" ? { next: `Call get_render with renderId "${job.id}" (waitSec up to 290) until status is done.` } : {}),
  };
}

function ok(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: data as Record<string, unknown>,
  };
}

function fail(err: unknown): CallToolResult {
  const message =
    err instanceof ServiceError
      ? `${err.code}: ${err.message}`
      : err instanceof VideoInputError
        ? `INVALID_VIDEO: ${err.message}`
      : err instanceof z.ZodError
        ? `INVALID_INPUT: ${err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`
        : err instanceof Error
          ? err.message
          : String(err);
  return { isError: true, content: [{ type: "text", text: message }] };
}

async function run(fn: () => unknown | Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

export interface McpOptions {
  /** Allow `filePath` video inputs (local stdio/CLI only — never on a public HTTP server). */
  allowLocalFiles?: boolean;
}

export function createMcpServer(service: ArchitectService, baseUrl: string, options: McpOptions = {}): McpServer {
  const server = new McpServer(
    { name: "video-architect", title: APP_NAME, version: APP_VERSION },
    {
      instructions:
        "Video Architect turns scripts into frame-accurate video production blueprints for AI editing pipelines. " +
        "Start with analyze_script (or create_blueprint_from_segments if you already split the script), or analyze_video when you have footage — Gemini watches the frames and audio. " +
        "No AI key on the server? You are the planner: split the script into 2-4 s shots yourself (hook within 3-5 s, every word kept) and send them with create_blueprint_from_segments; the server times, checks and renders them. " +
        "Fix qa issues with edit_segments, " +
        "then export_blueprint: generation_jsonl for text-to-video jobs, otio/fcpxml/fcp7xml/edl for the NLE timeline, srt/vtt for captions. " +
        "To get an actual MP4 back: make_video (script or footage in, video out) or render_video for an existing blueprint. " +
        "Just need B-roll for something the user is already editing? find_clips → look_at_clip → pull_clip work on their own, and broll_for_script takes a script or a timed transcript. " +
        (options.allowLocalFiles ? "To edit with your own tools, make_edit_kit writes a folder with every clip, the voice, captions and an edit.json you can change and re-render. " : "") +
        "Prefer real clips over generated ones: they're free. Respect rights: tell the user about clips marked check. " +
        "User's own files: add_media (url/path), or create_upload_link when you're in a chat app and the files are on the user's device. " +
        "B-roll: broll_jobs lists shots that need visuals with prompts; generate them with any image/video tools you have (e.g. Higgsfield, OpenArt, fal MCPs) and attach_media the result URLs, or render_video generateBroll=true to let the server generate them (veo/fal/higgsfield/openrouter). " +
        "Read the video-architect://guide resource for the full workflow.",
    },
  );

  const readOnly = { readOnlyHint: true, openWorldHint: false } as const;

  server.registerTool(
    "get_capabilities",
    {
      title: "Get capabilities",
      description: "Lists planner availability, supported settings with defaults, and export formats.",
      inputSchema: {},
      annotations: readOnly,
    },
    () =>
      run(() => ({
        ...service.capabilities(),
        defaultSettings: ProductionSettingsSchema.parse({}),
        exportFormats: EXPORT_FORMATS.map((f) => ({ format: f, ...EXPORT_FORMAT_INFO[f] })),
      })),
  );

  server.registerTool(
    "analyze_script",
    {
      title: "Analyze script into blueprint",
      description:
        "Splits a narration script into timed 2-4s visual segments with a hook, visual concepts, stock queries, search links, " +
        "text-to-video prompts and audio cues. mode=auto uses Gemini when configured and falls back to the offline heuristic planner. " +
        "Returns a compact summary; call get_blueprint for full detail.",
      inputSchema: {
        script: ScriptSchema.describe("The full narration / voiceover script."),
        title: z.string().max(200).optional().describe("Optional title override."),
        mode: z.enum(["auto", "ai", "heuristic"]).optional().describe("auto (default), ai (Gemini only), heuristic (offline, deterministic)."),
        settings: SettingsInput,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => run(async () => summarize(await service.analyzeScript(args))),
  );

  server.registerTool(
    "analyze_video",
    {
      title: "Watch a video with Gemini",
      description:
        "Gemini watches the video itself (frames + audio, not just a transcript). Tasks: " +
        "plan_edit — raw footage/A-roll → stored rough-cut blueprint with sourceIn/Out points, dead air and bad takes removed, B-roll cut-aways suggested (exports include an A-roll track referencing the source file); " +
        "review_cut — score an edited video (hook within the 3-5s window, pacing, retention risks) with timestamped fixes; pass blueprintId to compare against a plan; " +
        "breakdown — reverse-engineer a reference/viral video's shots, hook and style to emulate. " +
        "Requires GEMINI_API_KEY on the server. Accepts a YouTube URL, a public https video URL" +
        (options.allowLocalFiles ? ", a local filePath" : "") +
        ", or small inline videoBase64 (<18MB).",
      inputSchema: {
        task: VideoTaskSchema,
        videoUrl: z.string().max(2000).optional().describe("YouTube link or public https URL to a video file."),
        ...(options.allowLocalFiles ? { filePath: z.string().optional().describe("Path to a local video file.") } : {}),
        videoBase64: z.string().optional().describe("Base64 video bytes for short clips."),
        mediaId: z.string().optional().describe("A video already in the media library (med_...), e.g. from add_media."),
        mimeType: z.string().optional().describe("MIME type for videoBase64/filePath, e.g. video/mp4."),
        title: z.string().max(200).optional(),
        instructions: z.string().max(4000).optional().describe("Editor notes, e.g. 'keep it under 60s, cut the sponsor read'."),
        blueprintId: z.string().optional().describe("review_cut only: the blueprint this edit was made from."),
        sampleFps: z.number().min(0.1).max(10).optional().describe("Frames/sec Gemini samples (default 1). 2-5 gives tighter cut points for fast footage but costs more."),
        settings: SettingsInput,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      run(async () => {
        const { mediaId } = args as { mediaId?: string };
        const video = mediaId
          ? { kind: "media" as const, id: mediaId }
          : parseVideoInput(args as { videoUrl?: string; filePath?: string; videoBase64?: string; mimeType?: string }, {
              allowLocalFiles: Boolean(options.allowLocalFiles),
            });
        const result = await service.analyzeVideo({ ...args, video });
        return result.task === "plan_edit" ? { ...result, blueprint: summarize(result.blueprint) } : result;
      }),
  );

  server.registerTool(
    "create_blueprint_from_segments",
    {
      title: "Create blueprint from your own segments",
      description:
        "Bring-your-own-LLM path: submit segments you already planned. Only `segment` (narration text) is required per item; " +
        "missing fields get sensible defaults, timing and search links are computed server-side.",
      inputSchema: {
        title: z.string().min(1).max(200),
        overallTone: z.string().max(500).optional(),
        segments: z.array(SegmentDraftSchema).min(1).max(500),
        script: z.string().optional().describe("Original script, kept for reference."),
        settings: SettingsInput,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ title, overallTone, segments, script, settings }) =>
      run(() => summarize(service.createFromDraft({ draft: { title, overallTone, segments }, settings, script }))),
  );

  server.registerTool(
    "import_blueprint",
    {
      title: "Import blueprint JSON",
      description: "Imports a blueprint exported as JSON (v2) or a legacy v1 {title, overallTone, segments} object and re-times it.",
      inputSchema: {
        blueprint: z.record(z.string(), z.unknown()).describe("The blueprint JSON object."),
        settings: SettingsInput,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ blueprint, settings }) => run(() => summarize(service.importBlueprint(blueprint, settings))),
  );

  server.registerTool(
    "get_blueprint",
    {
      title: "Get blueprint",
      description: "Fetches a blueprint. view=summary (default) is compact; view=full includes frames, timecodes, search links and all fields.",
      inputSchema: {
        blueprintId: BlueprintId,
        view: z.enum(["summary", "full"]).optional(),
      },
      annotations: readOnly,
    },
    ({ blueprintId, view }) =>
      run(() => {
        const bp = service.get(blueprintId);
        return view === "full" ? bp : summarize(bp);
      }),
  );

  server.registerTool(
    "list_blueprints",
    {
      title: "List blueprints",
      description: "Lists stored blueprints, most recently updated first.",
      inputSchema: { limit: z.number().int().min(1).max(200).optional() },
      annotations: readOnly,
    },
    ({ limit }) => run(() => ({ blueprints: service.list(limit) })),
  );

  server.registerTool(
    "edit_segments",
    {
      title: "Edit segments",
      description:
        "Applies one or more operations atomically, then re-lays out the timeline: " +
        "update {segmentId, patch}, insert {afterSegmentId?, segment}, delete {segmentId}, move {segmentId, toIndex}, split {segmentId, atText}. " +
        "patch.durationSec locks a duration (null unlocks). Returns the new summary with a bumped revision.",
      inputSchema: {
        blueprintId: BlueprintId,
        operations: z.array(SegmentOperationSchema).min(1).max(100),
        expectedRevision: ExpectedRevision,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    ({ blueprintId, operations, expectedRevision }) =>
      run(() => summarize(service.editSegments(blueprintId, operations, expectedRevision))),
  );

  server.registerTool(
    "retime_blueprint",
    {
      title: "Retime / conform blueprint",
      description:
        "Changes production settings (fps, aspect ratio, pace, segment bounds, targetDurationSec, generative model) and recomputes every timing. Segment ids are preserved.",
      inputSchema: {
        blueprintId: BlueprintId,
        settings: SettingsPatchSchema,
        expectedRevision: ExpectedRevision,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ blueprintId, settings, expectedRevision }) => run(() => summarize(service.retime(blueprintId, settings, expectedRevision))),
  );

  server.registerTool(
    "export_blueprint",
    {
      title: "Export blueprint",
      description:
        "Renders a blueprint to an editor/pipeline format: " +
        EXPORT_FORMATS.map((f) => `${f} (${EXPORT_FORMAT_INFO[f].description})`).join("; ") +
        ". Timeline formats reference placeholder media <segmentId>.<ext> so generated clips relink automatically.",
      inputSchema: {
        blueprintId: BlueprintId,
        format: ExportFormatSchema,
        mediaPathPrefix: z.string().max(500).optional().describe("Folder or URL prefix for placeholder media, e.g. /Volumes/Media/proj/"),
        mediaExtension: z.string().regex(/^\.?[A-Za-z0-9]{1,8}$/).optional().describe("Placeholder media extension (default mp4)."),
      },
      annotations: readOnly,
    },
    async ({ blueprintId, format, mediaPathPrefix, mediaExtension }) => {
      try {
        const result = service.export(blueprintId, format, { mediaPathPrefix, mediaExtension });
        return {
          content: [
            { type: "text", text: `${result.filename} (${result.mimeType})` },
            {
              type: "resource",
              resource: {
                uri: `blueprint://${blueprintId}/export/${format}`,
                mimeType: result.mimeType,
                text: result.content,
              },
            },
          ],
        };
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "delete_blueprint",
    {
      title: "Delete blueprint",
      description: "Permanently deletes a stored blueprint.",
      inputSchema: { blueprintId: BlueprintId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ blueprintId }) =>
      run(() => {
        service.delete(blueprintId);
        return { deleted: blueprintId };
      }),
  );

  // -------------------------------------------------- media + rendering

  const local = Boolean(options.allowLocalFiles);
  const defaultWait = local ? 50 : 0;
  const WaitSec = z
    .number()
    .min(0)
    .max(290)
    .optional()
    .describe(`Seconds to wait for the video before returning (default ${defaultWait}). Rendering keeps going in the background either way.`);
  const renderShape = RenderRequestSchema.shape;
  const renderInput = {
    voiceover: renderShape.voiceover.optional(),
    voice: renderShape.voice,
    voiceStyle: renderShape.voiceStyle,
    fitToVoiceover: renderShape.fitToVoiceover.optional(),
    captions: renderShape.captions.optional(),
    titles: renderShape.titles.optional(),
    quality: renderShape.quality.optional(),
    findBroll: renderShape.findBroll.optional(),
    clipSources: renderShape.clipSources,
    clipRights: renderShape.clipRights.optional(),
    generateBroll: renderShape.generateBroll.optional(),
    brollProvider: renderShape.brollProvider.optional(),
    brollModel: renderShape.brollModel,
    brollKind: renderShape.brollKind.optional(),
    brollParams: renderShape.brollParams,
    maxGeneratedClips: renderShape.maxGeneratedClips.optional(),
    sourceMedia: renderShape.sourceMedia,
    music: renderShape.music,
    musicVolume: renderShape.musicVolume,
    ...(local ? { brollDir: renderShape.brollDir, outputPath: renderShape.outputPath } : {}),
  };

  server.registerTool(
    "add_media",
    {
      title: "Add media (footage, B-roll, image, music)",
      description:
        "Adds a file to the media library and returns its med_ id. Use the id as a shot's B-roll (edit_segments patch {media}), " +
        "as A-roll footage (render_video sourceMedia / make_video video / analyze_video mediaId) or as music. " +
        (local ? "filePath reads a file on this computer (registered in place, not copied). " : "") +
        "url downloads a public https file; base64 is for small files.",
      inputSchema: {
        ...(local ? { filePath: z.string().optional().describe("Local file path (video, image or audio).") } : {}),
        url: z.string().max(2000).optional().describe("Public https URL of a video/image/audio file."),
        base64: z.string().optional().describe("File bytes as base64 (small files)."),
        name: z.string().max(200).optional().describe("File name incl. extension, e.g. broll-city.mp4 (required with base64)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) =>
      run(() =>
        service.withMedia(async () => {
          const a = args as { filePath?: string; url?: string; base64?: string; name?: string };
          const given = [a.filePath, a.url, a.base64].filter(Boolean).length;
          if (given !== 1) throw new ServiceError(`Provide exactly one of ${local ? "filePath, " : ""}url or base64.`, 400, "INVALID_INPUT");
          if (a.filePath) return service.media.addLocalFile(a.filePath, { name: a.name });
          if (a.url) return service.media.addUrl(a.url);
          if (!a.name) throw new ServiceError("name (with extension) is required with base64.", 400, "INVALID_INPUT");
          return service.media.addBuffer(a.name, Buffer.from(a.base64!, "base64"));
        }),
      ),
  );

  server.registerTool(
    "list_media",
    {
      title: "List media",
      description: "Lists the media library (uploads, local files, downloads and Veo-generated clips).",
      inputSchema: { kind: z.enum(["video", "image", "audio", "other"]).optional() },
      annotations: readOnly,
    },
    ({ kind }) => run(() => ({ media: service.media.list(kind) })),
  );

  server.registerTool(
    "render_video",
    {
      title: "Render blueprint to MP4",
      description:
        "Renders a blueprint into a finished MP4 with ffmpeg: each shot uses its attached media, else the A-roll footage, else a captioned card; " +
        "narration is voiced (Gemini TTS, or the computer's voice) and shots are re-timed to the voice; captions and on-screen text are burned in. " +
        "findBroll=true fills empty shots with real clips found online (free stock, public domain, Creative Commons; clipRights=any adds YouTube and Giphy). " +
        "generateBroll=true fills empty B-roll shots with generated clips or stills (paid) from brollProvider: veo, fal (fal.ai), higgsfield or openrouter — whichever the server has keys for. Returns a render job — " +
        (local ? "the finished file path and " : "") +
        "a downloadUrl once status is done.",
      inputSchema: { blueprintId: BlueprintId, ...renderInput, waitSec: WaitSec },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ blueprintId, waitSec, ...req }) =>
      run(async () => {
        const job = service.startRender(blueprintId, req, { allowLocalFiles: local });
        return renderView(await service.waitRender(job.id, (waitSec ?? defaultWait) * 1000), baseUrl, local);
      }),
  );

  server.registerTool(
    "make_video",
    {
      title: "Make a video (script or footage → MP4)",
      description:
        "One call from input to finished video. script: plans shots, voices the narration, renders captions/cards/B-roll. " +
        "video: Gemini watches raw footage, cuts dead air and bad takes, then renders the rough cut from the real footage. " +
        "video accepts a med_ id, a public https URL" +
        (local ? " or a local file path" : "") +
        " (not YouTube — the renderer needs the file). Same render options as render_video.",
      inputSchema: {
        script: MakeVideoSchema.shape.script,
        video: MakeVideoSchema.shape.video,
        instructions: MakeVideoSchema.shape.instructions,
        title: MakeVideoSchema.shape.title,
        settings: SettingsInput,
        ...renderInput,
        waitSec: WaitSec,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ waitSec, ...req }) =>
      run(async () => {
        const job = service.startMake(req, { allowLocalFiles: local });
        return renderView(await service.waitRender(job.id, (waitSec ?? defaultWait) * 1000), baseUrl, local);
      }),
  );

  server.registerTool(
    "get_render",
    {
      title: "Get render status",
      description: "Status of a render_video / make_video job. Pass waitSec to block until it finishes (up to 290s per call).",
      inputSchema: { renderId: z.string().describe("rnd_... id from render_video or make_video"), waitSec: WaitSec },
      annotations: readOnly,
    },
    ({ renderId, waitSec }) => run(async () => renderView(await service.waitRender(renderId, (waitSec ?? defaultWait) * 1000), baseUrl, local)),
  );

  // ------------------------------------------------- real clips (B-roll finder)

  const trusted = local;
  const status = service.clips.status();
  const sourceNote = `Sources ready now: ${status.filter((s) => s.ready).map((s) => s.source).join(", ") || "none"}.` + (status.some((s) => !s.ready) ? ` Not set up: ${status.filter((s) => !s.ready).map((s) => s.source).join(", ")} (get_capabilities says what each needs).` : "");

  server.registerTool(
    "find_clips",
    {
      title: "Find real clips",
      description:
        "Searches YouTube, Giphy, Pexels, Pixabay, Wikimedia Commons and NASA for real footage. Works on its own: no script or blueprint needed. " +
        "Use 2-4 concrete, filmable words. Returns refs for look_at_clip and pull_clip, plus a numbered picture of the thumbnails so you can choose by eye. " +
        "rights: free = use it; credit = Creative Commons, name the author; check = someone else owns it (most YouTube and Giphy clips), so tell the user before they publish. " +
        sourceNote,
      inputSchema: {
        query: z.string().min(1).max(200),
        sources: z.array(z.enum(CLIP_SOURCES)).optional().describe("Default: all that are set up. giphy for memes and reactions, youtube for real events, people, movie or viral moments, pexels/pixabay for clean stock."),
        kind: z.enum(["video", "image"]).optional().describe("Default video."),
        orientation: z.enum(["landscape", "portrait", "square"]).optional().describe("portrait for 9:16 videos. Wide clips are cropped to fit, so it's a preference, not a must."),
        rights: z.enum(["any", "reusable"]).optional().describe("reusable = only free and credit results (YouTube: Creative Commons videos). Default any."),
        limit: z.number().int().min(1).max(40).optional().describe("Default 12."),
        thumbnails: z.boolean().optional().describe("Include the picture of thumbnails. Default true."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ thumbnails, ...req }) => {
      try {
        const found = await service.withMedia(() => service.clips.find(req, trusted));
        const sheet = thumbnails === false ? null : await service.clips.thumbnails(found.clips).catch(() => null);
        const result = ok({
          ...found,
          clips: found.clips.map((c, i) => ({ n: i + 1, ...c })),
          next: found.clips.length ? "look_at_clip to see frames of one, then pull_clip with its ref (and startSec/durationSec for the part you want)." : "Try simpler or different words, or other sources.",
        });
        if (sheet) result.content.push({ type: "image", data: sheet.toString("base64"), mimeType: "image/jpeg" });
        return result;
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "look_at_clip",
    {
      title: "Look at a clip",
      description:
        "Shows frames of a video as one picture, each labelled with its time in seconds, so you can see what's in it, pick the exact moment to pull, or check a finished render. " +
        "Works on a ref from find_clips, a med_ id, a rnd_ render, or an https link (YouTube too, up to 30 minutes long)" +
        (local ? ", or a local file" : "") +
        ". Zoom in with startSec and durationSec.",
      inputSchema: {
        clip: z.string().min(1).max(2000).describe("Ref (pexels:123, youtube:ID…), med_ id, rnd_ id, https link" + (local ? " or file path" : "")),
        startSec: z.number().nonnegative().optional(),
        durationSec: z.number().positive().optional(),
        frames: z.number().int().min(1).max(24).optional().describe("Default 9."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ clip, ...opts }) => {
      try {
        const ref = clip.trim();
        let file: string | undefined;
        if (ref.startsWith("rnd_")) {
          file = service.getRender(ref).result?.path;
          if (!file) throw new ServiceError(`${ref} has no finished video yet.`, 404, "NOT_FOUND");
        } else if (local && !isMediaId(ref) && !/^[a-z]+:/i.test(ref.replace(/^[a-z]:[\\/]/i, "/"))) {
          file = (await service.withMedia(() => service.media.resolve(ref, { allowLocalFiles: true }))).path;
        }
        const r = await service.withMedia(() => service.clips.look({ ref, ...opts }, trusted, file));
        const { image, ...info } = r;
        const result = ok({ clip: ref, ...info });
        result.content.push({ type: "image", data: image.toString("base64"), mimeType: "image/jpeg" });
        return result;
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "pull_clip",
    {
      title: "Pull clips",
      description:
        "Downloads clips (or just the seconds you want) into the media library and returns med_ ids with their credit line. " +
        "clip is a ref from find_clips or any https link: a YouTube, Vimeo, TikTok or X page, or a direct video/image file. " +
        "Web videos are cut to 15 seconds unless you give durationSec. " +
        (local ? "Give outputDir to also save the files in the user's project folder, for an edit you're making with other tools. " : "") +
        "Give blueprintId and segmentId to put a clip straight on a shot.",
      inputSchema: {
        clips: z
          .array(
            z.object({
              clip: z.string().min(1).max(2000),
              startSec: z.number().nonnegative().optional(),
              durationSec: z.number().positive().max(600).optional(),
              segmentId: z.string().optional().describe("Shot to put it on (needs blueprintId)."),
              name: z.string().max(100).optional().describe("File name to save as, without extension."),
            }),
          )
          .min(1)
          .max(20),
        blueprintId: BlueprintId.optional(),
        ...(local ? { outputDir: z.string().max(1000).optional().describe("Folder to save copies in.") } : {}),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) =>
      run(async () => {
        const { clips, blueprintId, outputDir } = args as typeof args & { outputDir?: string };
        if (blueprintId) service.get(blueprintId);
        if (clips.some((c) => c.segmentId) && !blueprintId) throw new ServiceError("segmentId needs blueprintId.", 400, "INVALID_INPUT");
        const pulled = await pool(clips, 3, async (c) => {
          try {
            const rec = await service.withMedia(() => service.clips.pull({ ref: c.clip, startSec: c.startSec, durationSec: c.durationSec }, trusted));
            const file = local && outputDir ? service.media.copyTo(rec.id, outputDir, c.name ?? path.parse(rec.name).name) : local ? service.media.filePath(rec.id) : undefined;
            const { credit, sourceKey: _key, sourceUrl: _url, ...rest } = rec;
            return { clip: c.clip, segmentId: c.segmentId, mediaId: rec.id, ...(file ? { file } : {}), kind: rest.kind, durationSec: rest.durationSec, width: rest.width, height: rest.height, credit };
          } catch (err) {
            return { clip: c.clip, segmentId: c.segmentId, error: err instanceof Error ? err.message : String(err) };
          }
        });
        const ops = pulled.flatMap((p) => ("mediaId" in p && p.segmentId ? [{ op: "update" as const, segmentId: p.segmentId, patch: { media: p.mediaId } }] : []));
        const bp = ops.length ? service.editSegments(blueprintId!, ops) : undefined;
        if (pulled.every((p) => "error" in p)) throw new ServiceError(pulled.map((p) => `${p.clip}: ${(p as { error: string }).error}`).join("; "), 502, "PULL_FAILED");
        return {
          clips: pulled,
          ...(bp ? { blueprintId: bp.id, revision: bp.revision } : {}),
          ...(pulled.some((p) => "credit" in p && p.credit?.rights === "check") ? { note: "Some of these belong to someone else. Tell the user, so they can decide whether they may publish them." } : {}),
        };
      }),
  );

  server.registerTool(
    "broll_for_script",
    {
      title: "B-roll for a script or transcript",
      description:
        "Drop in a script or a transcript and get B-roll for it. A timed transcript (SRT, VTT, or [00:12] lines) keeps its times, so the clips can be laid over a video that's already edited. " +
        "For the best matches, read the text yourself and pass moments with your own search words; text alone falls back to keywords. " +
        "mode=options lists clips per moment for you to choose from; mode=pull downloads the best one for each" +
        (local ? " (outputDir saves the files with broll.json, which has the placement times, and credits.md)" : "") +
        ". Nothing is rendered. The returned blueprintId also works with render_video" + (local ? " and make_edit_kit" : "") + ".",
      inputSchema: {
        text: BrollRequestSchema.shape.text,
        moments: BrollRequestSchema.shape.moments,
        title: BrollRequestSchema.shape.title,
        settings: SettingsInput,
        mode: BrollRequestSchema.shape.mode.optional(),
        optionsPerMoment: BrollRequestSchema.shape.optionsPerMoment.optional(),
        maxMoments: BrollRequestSchema.shape.maxMoments.optional(),
        sources: BrollRequestSchema.shape.sources,
        rights: BrollRequestSchema.shape.rights,
        ...(local ? { outputDir: BrollRequestSchema.shape.outputDir, transcriptPath: z.string().max(1000).optional().describe("Read text from this file instead (.txt, .md, .srt, .vtt).") } : {}),
        waitSec: WaitSec,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      run(async () => {
        const { waitSec, transcriptPath, ...req } = args as typeof args & { transcriptPath?: string };
        if (transcriptPath) {
          if (req.text) throw new ServiceError("Give text or transcriptPath, not both.", 400, "INVALID_INPUT");
          if (!/\.(txt|md|srt|vtt)$/i.test(transcriptPath)) throw new ServiceError("transcriptPath must be a .txt, .md, .srt or .vtt file.", 400, "INVALID_INPUT");
          req.text = fs.readFileSync(path.resolve(transcriptPath), "utf8");
        }
        const job = service.startBroll(req, { allowLocalFiles: local });
        return renderView(await service.waitRender(job.id, (waitSec ?? defaultWait) * 1000), baseUrl, local);
      }),
  );

  if (local) {
    server.registerTool(
      "make_edit_kit",
      {
        title: "Make an edit kit folder",
        description:
          "Turns a blueprint into a folder you can edit in: edit.json (the timeline), one ready clip per shot, originals, narration audio, captions, credits.md and preview.mp4. " +
          "Change edit.json and call render_edit_kit for a new MP4, or use the files with ffmpeg, Remotion, HyperFrames or your own tools. EDITING.md in the folder explains it. " +
          "Same options as render_video; findBroll=true fills empty shots with real clips first.",
        inputSchema: {
          blueprintId: BlueprintId,
          outputDir: z.string().max(1000).describe("New or empty folder in the user's project, e.g. /path/to/project/edits/my-video."),
          ...Object.fromEntries(Object.entries(renderInput).filter(([k]) => k !== "outputPath")) as Omit<typeof renderInput, "outputPath">,
          waitSec: WaitSec,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      ({ blueprintId, waitSec, ...req }) =>
        run(async () => {
          const job = service.startKit(blueprintId, req, { allowLocalFiles: true });
          return renderView(await service.waitRender(job.id, (waitSec ?? defaultWait) * 1000), baseUrl, true);
        }),
    );

    server.registerTool(
      "render_edit_kit",
      {
        title: "Render an edit kit",
        description: "Makes the MP4 again from a kit folder's edit.json after you changed it (order, lengths, clips, text, music). quality=draft is quick.",
        inputSchema: {
          dir: z.string().min(1).max(1000).describe("The kit folder."),
          outputPath: z.string().max(1000).optional().describe("Default: final.mp4 in the folder."),
          quality: renderShape.quality.optional(),
          waitSec: WaitSec,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      ({ dir, waitSec, ...opts }) =>
        run(async () => {
          const job = service.startKitRender(dir, opts);
          return renderView(await service.waitRender(job.id, (waitSec ?? defaultWait) * 1000), baseUrl, true);
        }),
    );
  }

  server.registerTool(
    "broll_jobs",
    {
      title: "List shots that need B-roll",
      description:
        "Shots with no picture yet, with search words for find_clips and a ready-to-use text-to-image/video prompt, duration and aspect ratio for each. " +
        "Real clips first: find_clips and pull_clip are free. To generate instead: " +
        "generate them with any image/video tool you have (Higgsfield, OpenArt, fal, Runway MCPs…), then attach the results with attach_media. " +
        "Or let the server do it: render_video generateBroll=true (configuredGenerators lists the providers it has keys for).",
      inputSchema: { blueprintId: BlueprintId },
      annotations: readOnly,
    },
    ({ blueprintId }) =>
      run(() => {
        const bp = service.get(blueprintId);
        const hasSource = Boolean(bp.sourceMedia?.ref);
        const shots = segmentsMissingVisuals(bp, undefined, hasSource).filter((s) => s.broll || s.sourceInSec === null);
        return {
          blueprintId: bp.id,
          revision: bp.revision,
          aspectRatio: bp.settings.aspectRatio,
          shots: shots.map((s) => ({
            segmentId: s.id,
            durationSec: s.durationSec,
            prompt: s.generationPrompt,
            searchQueries: s.stockQuery,
            ...(s.memeReference ? { memeReference: s.memeReference } : {}),
            ...(s.negativePrompt ? { negativePrompt: s.negativePrompt } : {}),
            visualConcept: s.visualConcept,
            narration: s.segment,
          })),
          configuredGenerators: service.generators().map((g) => ({ provider: g.id, kinds: g.kinds, models: g.models })),
          next: shots.length
            ? "Find real clips (find_clips, then pull_clip with blueprintId and segmentId), or generate each shot (video or image) with your own tools, then call attach_media {blueprintId, items:[{segmentId, media:<https URL>}]}. Or render_video with generateBroll=true."
            : "Every shot has a picture. Call render_video.",
        };
      }),
  );

  server.registerTool(
    "attach_media",
    {
      title: "Attach B-roll to shots",
      description:
        "Puts media on shots in one call. media is a med_ id, a public https URL (downloaded and kept, so expiring links from generators are safe)" +
        (local ? ", or a local file path" : "") +
        ". Use it after generating B-roll with another tool (Higgsfield, OpenArt, fal…) or after the user uploads files (create_upload_link).",
      inputSchema: {
        blueprintId: BlueprintId,
        items: z
          .array(z.object({ segmentId: z.string(), media: z.string().max(2000).describe("med_ id, https URL" + (local ? " or local path" : "")) }))
          .min(1)
          .max(100),
        expectedRevision: ExpectedRevision,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ blueprintId, items, expectedRevision }) =>
      run(async () => {
        service.get(blueprintId);
        const attached: { segmentId: string; mediaId: string; kind: string }[] = [];
        for (const item of items) {
          const ref = item.media.trim();
          const rec = await service.withMedia(async () => {
            if (isMediaId(ref)) {
              const r = service.media.get(ref);
              if (!r) throw new ServiceError(`Media ${ref} not found.`, 404, "NOT_FOUND");
              return r;
            }
            if (/^https:\/\//i.test(ref)) return service.media.addUrl(ref);
            if (!local) throw new ServiceError("media must be a med_ id or a public https URL on this server.", 400, "LOCAL_FILES_DISABLED");
            return service.media.addLocalFile(ref);
          });
          attached.push({ segmentId: item.segmentId, mediaId: rec.id, kind: rec.kind });
        }
        const bp = service.editSegments(
          blueprintId,
          attached.map((a) => ({ op: "update", segmentId: a.segmentId, patch: { media: a.mediaId } })),
          expectedRevision,
        );
        const remaining = segmentsMissingVisuals(bp, undefined, Boolean(bp.sourceMedia?.ref)).filter((s) => s.broll || s.sourceInSec === null);
        return {
          blueprintId: bp.id,
          revision: bp.revision,
          attached,
          shotsStillWithoutMedia: remaining.map((s) => s.id),
          next: remaining.length ? "Attach the rest, or render now (empty shots become captioned cards)." : "All shots have media. Call render_video.",
        };
      }),
  );

  server.registerTool(
    "create_upload_link",
    {
      title: "Create an upload link for the user",
      description:
        "Returns a web page link where the user uploads files from their phone or computer (footage, B-roll, images, music). " +
        "Use it when the user wants to use their own files but you can't send them yourself (chat apps). " +
        "Give them the url, wait until they say they're done, then call get_upload for the media ids.",
      inputSchema: {
        label: z.string().max(200).optional().describe("What to upload, shown on the page, e.g. 'Raw interview footage'."),
        expiresInHours: z.number().min(1).max(168).optional().describe("Default 24."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ label, expiresInHours }) =>
      run(() => {
        const link = service.uploads.create(label, expiresInHours);
        return { uploadId: link.id, url: `${baseUrl}/upload/${link.id}`, expiresAt: link.expiresAt, next: "Send the url to the user. When they're done, call get_upload with uploadId." };
      }),
  );

  server.registerTool(
    "get_upload",
    {
      title: "Get files from an upload link",
      description: "Lists the files the user uploaded through create_upload_link, with med_ ids to use as footage (make_video video, render_video sourceMedia), B-roll (attach_media) or music.",
      inputSchema: { uploadId: z.string().describe("upl_... id from create_upload_link") },
      annotations: readOnly,
    },
    ({ uploadId }) =>
      run(() => {
        const link = service.uploads.peek(uploadId);
        if (!link) throw new ServiceError(`Upload link ${uploadId} not found.`, 404, "NOT_FOUND");
        const media = link.mediaIds.map((id) => service.media.get(id)).filter(Boolean);
        return {
          uploadId: link.id,
          expiresAt: link.expiresAt,
          media,
          next: media.length ? "Use these med_ ids." : "Nothing uploaded yet. Ask the user to open the link and upload, then call again.",
        };
      }),
  );

  // ------------------------------------------------------------ resources

  server.registerResource(
    "guide",
    "video-architect://guide",
    { title: "Agent workflow guide", description: "How to drive Video Architect from an agent.", mimeType: "text/markdown" },
    (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: agentGuide(baseUrl) }] }),
  );

  server.registerResource(
    "blueprint",
    new ResourceTemplate("blueprint://{id}", {
      list: () => ({
        resources: service.list(50).map((b) => ({
          uri: `blueprint://${b.id}`,
          name: b.title,
          description: `${b.segments} segments, ${b.totalDurationSec}s, rev ${b.revision}`,
          mimeType: "application/json",
        })),
      }),
    }),
    { title: "Blueprint", description: "Full blueprint JSON", mimeType: "application/json" },
    (uri, { id }) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(service.get(String(id)), null, 2) }],
    }),
  );

  server.registerResource(
    "blueprint-export",
    new ResourceTemplate("blueprint://{id}/export/{format}", { list: undefined }),
    { title: "Blueprint export", description: `Blueprint rendered as one of: ${EXPORT_FORMATS.join(", ")}` },
    (uri, { id, format }) => {
      const result = service.export(String(id), ExportFormatSchema.parse(String(format)));
      return { contents: [{ uri: uri.href, mimeType: result.mimeType, text: result.content }] };
    },
  );

  // -------------------------------------------------------------- prompts

  server.registerPrompt(
    "produce_video_blueprint",
    {
      title: "Produce a video blueprint",
      description: "Guides the assistant through planning, QA, generation and timeline export for a script.",
      argsSchema: {
        script: z.string().describe("Narration script"),
        platform: z.string().optional().describe("youtube, youtube_shorts, tiktok, instagram_reels, x, linkedin"),
      },
    },
    ({ script, platform }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Use the Video Architect tools to build a production blueprint for the script below${platform ? ` targeting ${platform}` : ""}.\n` +
              "1) analyze_script (pick an aspectRatio that suits the platform). 2) Resolve every qa warning with edit_segments. " +
              "3) export generation_jsonl and list the clips to generate. 4) export otio (or the editor format I name) for assembly.\n\n" +
              `SCRIPT:\n${script}`,
          },
        },
      ],
    }),
  );

  return server;
}
