import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  EXPORT_FORMATS,
  EXPORT_FORMAT_INFO,
  ExportFormatSchema,
  ProductionSettingsSchema,
  ScriptSchema,
  SegmentDraftSchema,
  SegmentOperationSchema,
  VideoTaskSchema,
  type VideoBlueprint,
} from "../src/core";
import { APP_NAME, APP_VERSION, agentGuide } from "./guide";
import type { RenderJob } from "./jobs";
import { MakeVideoSchema, RenderRequestSchema } from "./pipeline";
import { ArchitectService, ServiceError } from "./service";
import { VideoInputError, parseVideoInput } from "./video";

const SettingsInput = ProductionSettingsSchema.partial().optional().describe(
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
        "Fix qa issues with edit_segments, " +
        "then export_blueprint: generation_jsonl for text-to-video jobs, otio/fcpxml/fcp7xml/edl for the NLE timeline, srt/vtt for captions. " +
        "To get an actual MP4 back: make_video (script or footage in, video out) or render_video for an existing blueprint; add your own footage/B-roll with add_media. " +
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
        settings: ProductionSettingsSchema.partial(),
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
    generateBroll: renderShape.generateBroll.optional(),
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
        "generateBroll=true fills empty B-roll shots with Veo clips (paid). Returns a render job — " +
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
