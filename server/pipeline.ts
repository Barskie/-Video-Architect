/**
 * Blueprint → finished MP4: optional Veo B-roll, voiceover (with the cut
 * re-timed to the real voice), A-roll footage, captions and music.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { ProductionSettingsSchema, type SegmentOperation, type VideoBlueprint } from "../src/core";
import { FfmpegError, findFfmpeg, FFMPEG_MISSING } from "./ffmpeg";
import type { RenderJobResult, JobUpdate } from "./jobs";
import { MediaError } from "./media";
import { renderBlueprint, segmentsMissingVisuals } from "./render";
import type { ArchitectService } from "./service";
import { ServiceError } from "./service";
import { isYouTubeUrl } from "./video";
import { buildVoiceover, resolveVoice } from "./voice";

export const RenderRequestSchema = z.object({
  voiceover: z
    .enum(["auto", "gemini", "system", "none"])
    .default("auto")
    .describe("Narration voice: auto = Gemini TTS if GEMINI_API_KEY is set, else the computer's built-in voice. A-roll shots keep their own audio."),
  voice: z.string().max(80).optional().describe("Voice name, e.g. Gemini 'Kore', 'Puck', 'Charon'; or a system voice."),
  voiceStyle: z.string().max(200).optional().describe("Delivery, e.g. 'energetic, fast-paced creator'."),
  fitToVoiceover: z.boolean().default(true).describe("Re-time shots to the real voiceover length (keeps voice and picture in sync)."),
  captions: z.boolean().default(true).describe("Burn in narration captions."),
  titles: z.boolean().default(true).describe("Burn in each shot's onScreenText."),
  quality: z.enum(["draft", "standard", "high"]).default("standard").describe("draft = 540p fast preview; standard/high = 1080p."),
  generateBroll: z
    .boolean()
    .default(false)
    .describe("Generate missing B-roll with Veo (needs GEMINI_API_KEY; billed per generated second)."),
  maxGeneratedClips: z.number().int().min(0).max(60).default(8).describe("Upper bound on Veo clips per render."),
  sourceMedia: z.string().max(2000).optional().describe("A-roll footage for rough cuts: media id, https URL or (local only) file path."),
  music: z.string().max(2000).optional().describe("Background music: media id, https URL or (local only) file path."),
  musicVolume: z.number().min(0).max(1).optional(),
  brollDir: z.string().max(1000).optional().describe("Local only: folder of <segmentId>.mp4/.png B-roll files."),
  outputPath: z.string().max(1000).optional().describe("Local only: where to write the MP4."),
});
export type RenderRequest = z.input<typeof RenderRequestSchema>;

export const MakeVideoSchema = RenderRequestSchema.extend({
  script: z.string().max(100_000).optional().describe("Narration script → planned, voiced, rendered."),
  video: z
    .string()
    .max(2000)
    .optional()
    .describe("Raw footage → Gemini rough cut → rendered: media id, https URL or (local only) file path."),
  instructions: z.string().max(4000).optional().describe("Editing notes for footage, e.g. 'keep it under 45s'."),
  title: z.string().max(200).optional(),
  settings: ProductionSettingsSchema.partial().optional(),
});
export type MakeVideoRequest = z.input<typeof MakeVideoSchema>;

export interface PipelineContext {
  allowLocalFiles: boolean;
  update?: JobUpdate;
  signal?: AbortSignal;
  /** Default output path when the request has none. */
  defaultOutput: string;
}

function localOnly(value: string | undefined, field: string, ctx: PipelineContext) {
  if (value && !ctx.allowLocalFiles) {
    throw new ServiceError(`${field} is only available from the CLI or stdio MCP server.`, 400, "LOCAL_FILES_DISABLED");
  }
}

function mediaFail(err: unknown): never {
  if (err instanceof MediaError) throw new ServiceError(err.message, err.code === "NOT_FOUND" ? 404 : 400, err.code);
  throw err;
}

export async function renderPipeline(
  service: ArchitectService,
  blueprintId: string,
  input: RenderRequest,
  ctx: PipelineContext,
): Promise<RenderJobResult> {
  const req = RenderRequestSchema.parse(input);
  localOnly(req.brollDir, "brollDir", ctx);
  localOnly(req.outputPath, "outputPath", ctx);
  if (!findFfmpeg()) throw new ServiceError(FFMPEG_MISSING, 503, "FFMPEG_MISSING");
  const update = ctx.update ?? (() => {});
  const resolve = (ref: string) =>
    service.media.resolve(ref, { allowLocalFiles: ctx.allowLocalFiles }).then((r) => r.path, mediaFail);
  let bp = service.get(blueprintId);
  const warnings: string[] = [];

  // ---- A-roll footage
  const sourceRef = req.sourceMedia ?? bp.sourceMedia?.ref;
  let sourcePath: string | undefined;
  if (sourceRef) {
    update({ stage: "media", message: "Loading footage" });
    sourcePath = await resolve(sourceRef);
  } else if (bp.segments.some((s) => s.sourceInSec !== null)) {
    const yt = bp.sourceMedia?.url && isYouTubeUrl(bp.sourceMedia.url);
    warnings.push(
      yt
        ? "This rough cut was planned from a YouTube link. Pass your own copy of the video as sourceMedia (upload it or give the file path) to render the real footage."
        : "No source footage attached; A-roll shots render as cards. Pass sourceMedia.",
    );
  }

  // ---- generated B-roll (Veo)
  let generatedClips = 0;
  if (req.generateBroll) {
    if (!service.planner.available || !service.planner.generateClip) {
      throw new ServiceError("generateBroll needs GEMINI_API_KEY (Veo generates the clips).", 503, "AI_UNAVAILABLE");
    }
    const missing = segmentsMissingVisuals(bp, req.brollDir, false)
      .filter((s) => s.broll && s.sourceInSec === null)
      .slice(0, req.maxGeneratedClips);
    const ops: SegmentOperation[] = [];
    const aspect = (bp.settings.aspectRatio === "16:9" || bp.settings.aspectRatio === "21:9" ? "16:9" : "9:16") as "16:9" | "9:16";
    let done = 0;
    for (const seg of missing) {
      update({ stage: "broll", progress: done / Math.max(1, missing.length) * 0.4, message: `Generating B-roll ${done + 1}/${missing.length} with Veo` });
      const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "va-veo-")), `${seg.id}.mp4`);
      try {
        await service.planner.generateClip(seg.generationPrompt, {
          aspectRatio: aspect,
          durationSec: seg.durationSec <= 4 ? 4 : seg.durationSec <= 6 ? 6 : 8,
          negativePrompt: seg.negativePrompt,
          outputPath: tmp,
        });
        const rec = await service.media.importFile(tmp, `${seg.id}.mp4`, "generated", seg.generationPrompt.slice(0, 500));
        ops.push({ op: "update", segmentId: seg.id, patch: { media: rec.id } });
        generatedClips++;
      } catch (err) {
        warnings.push(`${seg.id}: B-roll generation failed (${err instanceof Error ? err.message : err}); used a card.`);
      } finally {
        fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
      }
      done++;
    }
    if (ops.length) bp = service.editSegments(bp.id, ops);
  }

  // ---- voiceover
  const provider = resolveVoice(req.voiceover, service.planner);
  if (req.voiceover !== "none" && req.voiceover !== "auto" && !provider) {
    throw new ServiceError(
      req.voiceover === "gemini" ? "voiceover=gemini needs GEMINI_API_KEY." : "No built-in text-to-speech found on this machine (install espeak-ng on Linux).",
      503,
      "VOICE_UNAVAILABLE",
    );
  }
  let voiceover: Map<string, string> | undefined;
  if (provider && bp.segments.some((s) => s.sourceInSec === null)) {
    update({ stage: "voiceover", progress: 0.4, message: `Recording voiceover (${provider})` });
    const clips = await buildVoiceover(bp, {
      provider,
      planner: service.planner,
      cacheDir: path.join(service.media.dir, "voice-cache"),
      voice: req.voice,
      style: req.voiceStyle,
      onProgress: (d, t) => update({ progress: 0.4 + (d / t) * 0.2, message: `Voiceover ${d}/${t}` }),
    });
    voiceover = new Map([...clips].map(([id, c]) => [id, c.path]));
    if (req.fitToVoiceover) {
      const frame = 1 / bp.settings.fps;
      const ops: SegmentOperation[] = [];
      for (const seg of bp.segments) {
        const clip = clips.get(seg.id);
        if (!clip || clip.durationSec <= 0) continue;
        const target = Math.round(Math.max(0.6, clip.durationSec + 0.25) * 100) / 100;
        if (Math.abs(target - seg.durationSec) > frame * 1.5) ops.push({ op: "update", segmentId: seg.id, patch: { durationSec: target } });
      }
      if (ops.length) bp = service.editSegments(bp.id, ops);
    }
  } else if (!provider && req.voiceover === "auto" && bp.segments.some((s) => s.sourceInSec === null)) {
    warnings.push("No voice available (no GEMINI_API_KEY and no built-in text-to-speech): the video has captions but no narration.");
  }

  const musicPath = req.music ? await resolve(req.music) : undefined;

  // ---- render
  const output = req.outputPath ? path.resolve(req.outputPath) : ctx.defaultOutput;
  update({ stage: "render", progress: 0.6, message: "Rendering" });
  let result;
  try {
    result = await renderBlueprint(bp, {
      outputPath: output,
      captions: req.captions,
      titles: req.titles,
      quality: req.quality,
      brollDir: req.brollDir ? path.resolve(req.brollDir) : undefined,
      sourcePath,
      voiceover,
      musicPath,
      musicVolume: req.musicVolume,
      resolveMedia: resolve,
      signal: ctx.signal,
      onProgress: (p) => update({ stage: "render", progress: 0.6 + (p.done / p.total) * 0.4, message: p.message }),
    });
  } catch (err) {
    if (err instanceof FfmpegError) throw new ServiceError(err.message, 500, "RENDER_FAILED");
    throw err;
  }
  const cards = result.segments.filter((s) => s.picture === "card").length;
  if (cards > 0 && !req.generateBroll) {
    warnings.push(
      `${cards} of ${result.segments.length} shots have no footage yet and render as text cards. Attach media (edit_segments patch {media}), drop <segmentId>.mp4 files in brollDir, or set generateBroll=true.`,
    );
  }
  return {
    blueprintId: bp.id,
    blueprintRevision: bp.revision,
    path: result.path,
    durationSec: result.durationSec,
    width: result.width,
    height: result.height,
    bytes: result.bytes,
    voiceover: voiceover ? provider : null,
    generatedClips,
    segments: result.segments.map((s) => ({ id: s.id, picture: s.picture, audio: s.audio })),
    warnings: [...warnings, ...result.warnings],
  };
}

/** Script or footage in, finished video out. */
export async function makeVideoPipeline(service: ArchitectService, input: MakeVideoRequest, ctx: PipelineContext): Promise<RenderJobResult> {
  const req = MakeVideoSchema.parse(input);
  const update = ctx.update ?? (() => {});
  if (Boolean(req.script) === Boolean(req.video)) throw new ServiceError("Provide exactly one of script or video.", 400, "INVALID_INPUT");
  let bp: VideoBlueprint;
  if (req.script) {
    update({ stage: "plan", progress: 0.02, message: "Planning shots" });
    bp = await service.analyzeScript({ script: req.script, title: req.title, settings: req.settings });
  } else {
    update({ stage: "watch", progress: 0.02, message: "Gemini is watching the footage" });
    const ref = req.video!.trim();
    if (isYouTubeUrl(ref)) {
      throw new ServiceError(
        "The renderer needs the actual video file, and YouTube videos can't be downloaded here. Upload your own copy (or pass the file path) instead.",
        400,
        "INVALID_VIDEO",
      );
    }
    const local = await service.media.resolve(ref, { allowLocalFiles: ctx.allowLocalFiles }).catch(mediaFail);
    const result = await service.analyzeVideo({
      video: { kind: "file", path: local.path, mimeType: local.record?.mimeType },
      task: "plan_edit",
      settings: req.settings,
      title: req.title,
      instructions: req.instructions,
      sourceRef: local.record?.id ?? (ctx.allowLocalFiles ? local.path : ref),
      sourceName: local.record?.name,
    });
    if (result.task !== "plan_edit") throw new Error("unreachable");
    bp = result.blueprint;
  }
  update({ blueprintId: bp.id });
  const render = await renderPipeline(service, bp.id, req, {
    ...ctx,
    update: (p) => update(p.progress === undefined ? p : { ...p, progress: 0.1 + p.progress * 0.9 }),
  });
  return render;
}
