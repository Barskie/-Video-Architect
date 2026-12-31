/**
 * Edit kit: one folder an AI agent (Claude Code, Codex, Grok Bot…) can edit in.
 *
 *   edit.json      the timeline: change it, then renderKit() makes the MP4 again
 *   clips/         one ready clip per shot: right shape, frame rate and length, no sound
 *   originals/     the files those clips came from, for reframing or another moment
 *   audio/         one narration (or footage sound) file per shot, plus narration.wav for the whole cut
 *   captions.srt/.vtt, credits.md, blueprint.json, preview.mp4, EDITING.md
 *
 * Every path in edit.json is relative to the folder, so the folder can be moved.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { ProductionSettingsSchema, buildBlueprint, toSrt, toVtt, type VideoBlueprint } from "../src/core";
import { frameRate } from "../src/core/timecode";
import { findFfmpeg, probeMedia, runFfmpeg } from "./ffmpeg";
import { isMediaId, type MediaCredit, type MediaStore } from "./media";
import { outputSize, pictureFilter, renderBlueprint, type RenderedSegment, type RenderQuality, type RenderResult } from "./render";

const CreditSchema = z.object({
  title: z.string(),
  author: z.string().nullable(),
  source: z.string(),
  page: z.string(),
  license: z.string(),
  licenseUrl: z.string().optional(),
  rights: z.enum(["free", "credit", "check"]),
});

const KitShotSchema = z.object({
  id: z.string().min(1).max(100),
  /** Where the shot starts, for reference. The order of the list is what counts. */
  startSec: z.number().optional(),
  durationSec: z.number().positive().max(600),
  clip: z.string().nullable(),
  clipStartSec: z.number().nonnegative().default(0),
  original: z.string().nullable().optional(),
  audio: z.string().nullable().default(null),
  narration: z.string().default(""),
  onScreenText: z.string().default(""),
  visualConcept: z.string().optional(),
  searchQueries: z.array(z.string()).optional(),
  memeReference: z.string().optional(),
  generationPrompt: z.string().optional(),
  transition: z.string().optional(),
  sfx: z.string().optional(),
  credit: CreditSchema.nullable().optional(),
});

export const KitManifestSchema = z.object({
  kitVersion: z.literal(1),
  title: z.string(),
  blueprintId: z.string().optional(),
  fps: z.number(),
  aspectRatio: ProductionSettingsSchema.shape.aspectRatio,
  width: z.number(),
  height: z.number(),
  durationSec: z.number(),
  captions: z.boolean().default(true),
  titles: z.boolean().default(true),
  music: z.object({ file: z.string(), volume: z.number().min(0).max(1).default(0.12) }).nullable().default(null),
  shots: z.array(KitShotSchema).min(1).max(500),
});
export type KitManifest = z.infer<typeof KitManifestSchema>;

/** What the render pipeline used, so the kit matches the preview exactly. */
export interface KitInputs {
  blueprint: VideoBlueprint;
  segments: RenderedSegment[];
  sourcePath?: string;
  voiceover?: Map<string, string>;
  musicPath?: string;
  musicVolume?: number;
  captions: boolean;
  titles: boolean;
}

const safeId = (id: string) => id.replace(/[^\w-]+/g, "_");

/** A hard link when the disk allows it (big footage costs no space), else a copy. */
function linkOrCopy(from: string, to: string) {
  fs.rmSync(to, { force: true });
  try {
    fs.linkSync(from, to);
  } catch {
    fs.copyFileSync(from, to);
  }
}

export function creditsMarkdown(title: string, items: { shot: string; credit: MediaCredit }[]): string {
  const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ");
  const line = (i: { shot: string; credit: MediaCredit }) =>
    `| ${i.shot} | [${cell(i.credit.title).replace(/[[\]]/g, "")}](${i.credit.page}) | ${cell(i.credit.author ?? "unknown")} | ${cell(i.credit.license)}${i.credit.licenseUrl ? ` ([terms](${i.credit.licenseUrl}))` : ""} |`;
  const group = (rights: MediaCredit["rights"], heading: string, note: string) => {
    const hits = items.filter((i) => i.credit.rights === rights);
    return hits.length ? ["", `## ${heading}`, "", note, "", "| Shot | Clip | By | Terms |", "|---|---|---|---|", ...hits.map(line)] : [];
  };
  return [
    `# Clip credits: ${title}`,
    ...(items.length ? [] : ["", "No outside clips were used."]),
    ...group("check", "Check before you publish", "Someone else owns these. Use them only with permission, or where the law allows it (for example fair use for commentary)."),
    ...group("credit", "Credit required", "Creative Commons: free to reuse when you name the author, for example in the video description."),
    ...group("free", "Free to use", "Stock or public domain. A credit is appreciated, not required."),
    "",
  ].join("\n");
}

const EDITING = `# How to edit this video (for AI agents)

\`edit.json\` is the timeline. \`shots\` play in list order, one after another.

**Fast way:** change \`edit.json\`, then rebuild the MP4:

    npx -y github:Barskie/-Video-Architect render-kit . -o final.mp4

(or the \`render_edit_kit\` tool of the video-architect MCP server). Add \`--quality draft\` for a quick look.

What you can change on a shot:
- order: move it in the list. Remove it to cut it.
- \`durationSec\`: its length. The narration in \`audio\` is cut off if the shot is shorter than it.
- \`clip\`: any video or image file, relative to this folder or absolute. \`clipStartSec\` skips into it. \`null\` makes a text card.
- \`onScreenText\`, \`narration\` (the caption; it doesn't re-record the voice), \`audio\` (\`null\` = silent).
- at the top: \`captions\`, \`titles\` (on or off), \`music\` ({"file","volume"} or null).

**Your own way:** cut with ffmpeg, Remotion, HyperFrames or anything else. Files in \`clips/\` are silent, already cropped,
at the project's size, frame rate and exact shot length. \`audio/narration.wav\` lines up with the full cut from 0:00.
\`originals/\` has the uncropped sources.

**Need a different clip?** \`find_clips\` → \`look_at_clip\` → \`pull_clip\` (CLI: \`clips find|look|pull\`), save it in this
folder and point \`clip\` at it. You can look at any clip or render as a sheet of frames with \`look_at_clip\`.

**Before publishing:** read \`credits.md\`. Clips under "Check before you publish" belong to someone else, so tell the user.
`;

/** Writes the kit folder. preview.mp4 is expected to be there already (the render writes it). */
export async function writeKit(dir: string, input: KitInputs, media: MediaStore, onProgress?: (message: string, done: number, total: number) => void): Promise<{ dir: string; manifest: string; data: KitManifest }> {
  const bp = input.blueprint;
  const { width, height } = outputSize(bp.settings.aspectRatio, "standard");
  const rate = frameRate(bp.settings.fps);
  const fpsExpr = `${rate.rateNum}/${rate.rateDen}`;
  const codec = findFfmpeg()?.h264 ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "17", "-pix_fmt", "yuv420p"] : ["-c:v", "mpeg4", "-q:v", "2", "-pix_fmt", "yuv420p"];
  for (const d of ["clips", "originals", "audio"]) fs.mkdirSync(path.join(dir, d), { recursive: true });

  const originals = new Map<string, string>();
  const keepOriginal = (file: string, name: string) => {
    const known = originals.get(file);
    if (known) return known;
    const rel = `originals/${name}${path.extname(file).toLowerCase()}`;
    linkOrCopy(file, path.join(dir, rel));
    originals.set(file, rel);
    return rel;
  };

  const shots: KitManifest["shots"] = [];
  const audioParts: string[] = [];
  for (const [i, seg] of bp.segments.entries()) {
    onProgress?.(`Packing shot ${i + 1}/${bp.segments.length}`, i, bp.segments.length);
    const name = safeId(seg.id);
    const used = input.segments.find((s) => s.id === seg.id);
    const frames = seg.durationFrames;
    const dur = (frames * rate.rateDen) / rate.rateNum;
    let clip: string | null = null;
    let original: string | null = null;
    if (used?.file) {
      const aroll = used.picture === "a_roll";
      original = keepOriginal(used.file, aroll ? "footage" : name);
      const probe = await probeMedia(used.file);
      const isImage = probe.isImage;
      const source = aroll
        ? ["-ss", String(seg.sourceInSec), "-t", dur.toFixed(6), "-i", used.file]
        : isImage
          ? ["-i", used.file]
          : ["-stream_loop", "-1", "-t", (dur + 0.5).toFixed(3), "-i", used.file];
      clip = `clips/${name}.mp4`;
      await runFfmpeg([...source, "-an", "-vf", pictureFilter(isImage, width, height, fpsExpr, frames), "-frames:v", String(frames), "-r", fpsExpr, ...codec, "-movflags", "+faststart", path.join(dir, clip)]);
    }

    // Sound, padded to the exact shot length so the parts add up to the full cut.
    const voice = input.voiceover?.get(seg.id);
    const fromSource = used?.audio === "source" && input.sourcePath;
    const part = path.join(dir, "audio", `${name}.wav`);
    const src = fromSource ? ["-ss", String(seg.sourceInSec), "-t", dur.toFixed(6), "-i", input.sourcePath!] : voice ? ["-i", voice] : ["-f", "lavfi", "-t", dur.toFixed(6), "-i", "anullsrc=r=48000:cl=stereo"];
    await runFfmpeg([...src, "-vn", "-af", `aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo,apad,atrim=0:${dur.toFixed(6)}`, "-c:a", "pcm_s16le", part]);
    audioParts.push(`${name}.wav`);

    const credit = seg.media && isMediaId(seg.media) ? media.get(seg.media)?.credit : undefined;
    shots.push({
      id: seg.id,
      startSec: seg.startSec,
      durationSec: seg.durationSec,
      clip,
      clipStartSec: 0,
      original,
      audio: fromSource || voice ? `audio/${name}.wav` : null,
      narration: seg.segment,
      onScreenText: seg.onScreenText,
      visualConcept: seg.visualConcept,
      searchQueries: seg.stockQuery,
      ...(seg.memeReference ? { memeReference: seg.memeReference } : {}),
      generationPrompt: seg.generationPrompt,
      transition: seg.transition,
      ...(seg.sfx ? { sfx: seg.sfx } : {}),
      credit: credit ?? null,
    });
  }

  const list = path.join(dir, "audio", ".list.txt");
  fs.writeFileSync(list, audioParts.map((f) => `file '${f}'`).join("\n") + "\n");
  await runFfmpeg(["-f", "concat", "-safe", "0", "-i", list, "-c:a", "pcm_s16le", path.join(dir, "audio", "narration.wav")]);
  fs.rmSync(list, { force: true });
  // Silent shots only needed a file for the join.
  shots.forEach((s, i) => {
    if (!s.audio) fs.rmSync(path.join(dir, "audio", audioParts[i]), { force: true });
  });

  let music: KitManifest["music"] = null;
  if (input.musicPath) {
    const file = `audio/music${path.extname(input.musicPath).toLowerCase()}`;
    linkOrCopy(input.musicPath, path.join(dir, file));
    music = { file, volume: input.musicVolume ?? 0.12 };
  }

  const data: KitManifest = {
    kitVersion: 1,
    title: bp.title,
    blueprintId: bp.id,
    fps: bp.settings.fps,
    aspectRatio: bp.settings.aspectRatio,
    width,
    height,
    durationSec: bp.totalDurationSec,
    captions: input.captions,
    titles: input.titles,
    music,
    shots,
  };
  const manifest = path.join(dir, "edit.json");
  fs.writeFileSync(manifest, JSON.stringify(data, null, 2) + "\n");
  fs.writeFileSync(path.join(dir, "blueprint.json"), JSON.stringify(bp, null, 2) + "\n");
  fs.writeFileSync(path.join(dir, "captions.srt"), toSrt(bp));
  fs.writeFileSync(path.join(dir, "captions.vtt"), toVtt(bp));
  fs.writeFileSync(path.join(dir, "credits.md"), creditsMarkdown(bp.title, shots.flatMap((s) => (s.credit ? [{ shot: s.id, credit: s.credit as MediaCredit }] : []))));
  fs.writeFileSync(path.join(dir, "EDITING.md"), EDITING);
  return { dir, manifest, data };
}

export class KitError extends Error {
  readonly code = "INVALID_INPUT";
}

/** Reads edit.json from a kit folder (or a path to the file itself). */
export function readKit(target: string): { dir: string; data: KitManifest } {
  const abs = path.resolve(target);
  const file = fs.existsSync(abs) && fs.statSync(abs).isDirectory() ? path.join(abs, "edit.json") : abs;
  if (!fs.existsSync(file)) throw new KitError(`No edit.json in ${target}. Make a kit first (make_edit_kit / \`kit\`).`);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new KitError(`edit.json is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
  const parsed = KitManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new KitError(`edit.json has a problem: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "root"}: ${i.message}`).join("; ")}`);
  }
  return { dir: path.dirname(file), data: parsed.data };
}

/** Renders the MP4 from edit.json as it stands now, and refreshes the caption files. */
export async function renderKit(target: string, opts: { outputPath?: string; quality?: RenderQuality; onProgress?: (message: string, done: number, total: number) => void } = {}): Promise<RenderResult> {
  const { dir, data } = readKit(target);
  const at = (p: string) => path.resolve(dir, p);
  const dupes = data.shots.map((s) => s.id).filter((id, i, all) => all.indexOf(id) !== i);
  if (dupes.length) throw new KitError(`edit.json uses the same shot id twice: ${[...new Set(dupes)].join(", ")}. Give each shot its own id.`);
  for (const s of data.shots) {
    for (const [field, file] of [["clip", s.clip], ["audio", s.audio]] as const) {
      if (file && !fs.existsSync(at(file))) throw new KitError(`Shot ${s.id}: ${field} "${file}" doesn't exist.`);
    }
  }
  if (data.music && !fs.existsSync(at(data.music.file))) throw new KitError(`music file "${data.music.file}" doesn't exist.`);

  const bp = buildBlueprint(
    {
      title: data.title || "Video",
      overallTone: "",
      segments: data.shots.map((s) => ({
        id: s.id,
        segment: s.narration.trim() || "-",
        onScreenText: s.onScreenText,
        visualConcept: s.visualConcept,
        durationSec: s.durationSec,
        ...(s.clip ? { media: at(s.clip) } : {}),
      })),
    },
    { fps: data.fps, aspectRatio: data.aspectRatio },
    { source: "import" },
  );
  data.shots.forEach((s, i) => {
    if (!s.narration.trim()) bp.segments[i].segment = "";
  });
  const spoken = { ...bp, segments: bp.segments.filter((s) => s.segment) };
  fs.writeFileSync(path.join(dir, "captions.srt"), toSrt(spoken));
  fs.writeFileSync(path.join(dir, "captions.vtt"), toVtt(spoken));
  return renderBlueprint(bp, {
    outputPath: path.resolve(opts.outputPath ?? path.join(dir, "final.mp4")),
    quality: opts.quality,
    captions: data.captions,
    titles: data.titles,
    voiceover: new Map(data.shots.flatMap((s) => (s.audio ? [[s.id, at(s.audio)] as [string, string]] : []))),
    mediaStart: new Map(data.shots.map((s) => [s.id, s.clipStartSec])),
    musicPath: data.music ? at(data.music.file) : undefined,
    musicVolume: data.music?.volume,
    resolveMedia: async (ref) => ref,
    onProgress: (p) => opts.onProgress?.(p.message, p.done, p.total),
  });
}

/** Folder for a kit when none is given: ./edits/<title>. */
export function defaultKitDir(title: string, base = process.cwd()): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "video";
  const root = path.parse(base).root === base ? os.homedir() : base;
  let dir = path.join(root, "edits", slug);
  for (let n = 2; fs.existsSync(dir); n++) dir = path.join(root, "edits", `${slug}-${n}`);
  return dir;
}
