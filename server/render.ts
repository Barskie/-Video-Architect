/**
 * Renders a blueprint to a finished MP4 with ffmpeg.
 *
 * Each segment becomes one frame-exact intermediate clip (picture + audio),
 * then the clips are joined with the concat demuxer. Per segment:
 *
 *   picture: attached media (seg.media) → <segmentId>.* in brollDir → A-roll
 *            source range → a title card (so you always get a watchable cut)
 *   audio:   A-roll source range → voiceover clip → silence
 *   text:    burned-in captions (narration) + on-screen text
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { frameRate, type AssetSegment, type VideoBlueprint } from "../src/core";
import { FFMPEG_MISSING, FfmpegError, findFfmpeg, probeMedia, runFfmpeg, type MediaProbe } from "./ffmpeg";
import { MEDIA_EXTENSIONS } from "./media";

export type RenderQuality = "draft" | "standard" | "high";

export interface RenderOptions {
  outputPath: string;
  captions?: boolean;
  /** On-screen text (seg.onScreenText) as a title at the top. */
  titles?: boolean;
  quality?: RenderQuality;
  /** Folder with <segmentId>.mp4/.mov/.png/... B-roll files (e.g. generated clips). */
  brollDir?: string;
  /** A-roll footage file (already resolved to a local path). */
  sourcePath?: string;
  /** Voiceover audio per segment id (local paths). */
  voiceover?: Map<string, string>;
  /** Background music (local path) and its level (0-1, default 0.12). */
  musicPath?: string;
  musicVolume?: number;
  /** Turns a segment's media ref into a local file. */
  resolveMedia?: (ref: string) => Promise<string>;
  /** Seconds to skip into a shot's media, per segment id. */
  mediaStart?: Map<string, number>;
  fontFile?: string;
  workDir?: string;
  keepWorkDir?: boolean;
  onProgress?: (p: { stage: string; done: number; total: number; message: string }) => void;
  signal?: AbortSignal;
}

export interface RenderedSegment {
  id: string;
  index: number;
  picture: "media" | "broll_dir" | "a_roll" | "image" | "card";
  audio: "source" | "voiceover" | "silence";
  file?: string;
}

export interface RenderResult {
  path: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  bytes: number;
  segments: RenderedSegment[];
  warnings: string[];
}

const here = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_FONT = path.resolve(here, "../assets/fonts/Inter-ExtraBold.otf");
const SYSTEM_FONTS = [
  "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
  "/Library/Fonts/Arial Bold.ttf",
  "C:\\Windows\\Fonts\\arialbd.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
  "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
  "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
];

export function findFont(): string | null {
  const env = process.env.VA_FONT;
  for (const f of [env, BUNDLED_FONT, ...SYSTEM_FONTS]) if (f && fs.existsSync(f)) return f;
  return null;
}

export function outputSize(aspect: string, quality: RenderQuality): { width: number; height: number } {
  const [aw, ah] = aspect.split(":").map(Number);
  const short = quality === "draft" ? 540 : 1080;
  const even = (n: number) => Math.round(n / 2) * 2;
  if (!aw || !ah) return { width: even((short * 16) / 9), height: short };
  return aw >= ah ? { width: even((short * aw) / ah), height: short } : { width: short, height: even((short * ah) / aw) };
}

/** Greedy word wrap to at most maxLines lines. */
export function wrapText(text: string, maxChars: number, maxLines = 3): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const w of words) {
    if (!line) line = w;
    else if ((line + " " + w).length <= maxChars) line += " " + w;
    else {
      lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = (kept[maxLines - 1] + " " + lines.slice(maxLines).join(" ")).slice(0, maxChars * 1.4).trim();
  return kept;
}

function findBrollFile(dir: string | undefined, id: string): string | undefined {
  if (!dir) return undefined;
  for (const ext of MEDIA_EXTENSIONS) {
    const f = path.join(dir, id + ext);
    if (fs.existsSync(f)) return f;
  }
  return undefined;
}

const ENCODE = {
  draft: { preset: "ultrafast", crf: 28 },
  standard: { preset: "veryfast", crf: 21 },
  high: { preset: "medium", crf: 18 },
} as const;

interface TextItem {
  lines: string[];
  fontSize: number;
  centerY: number;
  /** rrggbb */
  color: string;
  box?: boolean;
}

export type TextEngine = "drawtext" | "ass";

/**
 * drawtext: one filter per line, text via textfiles (no escaping needed).
 * ass: one .ass subtitle file per shot (for ffmpeg builds without drawtext,
 * e.g. the ffmpeg-static npm binary, which ships libass instead).
 */
function textFilter(items: TextItem[], engine: TextEngine, prefix: string, workDir: string, W: number, H: number, durSec: number): string | null {
  if (items.length === 0) return null;
  if (engine === "drawtext") {
    const parts: string[] = [];
    items.forEach((it, k) => {
      const lineH = Math.round(it.fontSize * 1.25);
      const top = Math.round(it.centerY - (it.lines.length * lineH) / 2);
      it.lines.forEach((line, i) => {
        const file = `${prefix}_${k}_${i}.txt`;
        fs.writeFileSync(path.join(workDir, file), line);
        const border = Math.max(2, Math.round(it.fontSize * 0.09));
        parts.push(
          [
            `drawtext=fontfile=font.otf:textfile=${file}:expansion=none`,
            `fontsize=${it.fontSize}:fontcolor=0x${it.color}`,
            it.box ? `box=1:boxcolor=black@0.55:boxborderw=${Math.round(it.fontSize * 0.3)}` : `borderw=${border}:bordercolor=black@0.9`,
            `x=(w-text_w)/2:y=${top + i * lineH}`,
          ].join(":"),
        );
      });
    });
    return parts.join(",");
  }
  const bgr = (hex: string) => `&H00${hex.slice(4, 6)}${hex.slice(2, 4)}${hex.slice(0, 2)}`.toUpperCase();
  const clean = (t: string) => t.replace(/[{}\\]/g, "");
  const end = new Date(Math.max(0.01, durSec + 1) * 1000).toISOString().slice(12, 22);
  const dialogue = items.map((it) => {
    const style = it.box ? "Boxed" : "Text";
    const border = Math.max(2, Math.round(it.fontSize * 0.09));
    const tags = `{\\an5\\pos(${Math.round(W / 2)},${Math.round(it.centerY)})\\fs${it.fontSize}\\1c${bgr(it.color)}&${it.box ? "" : `\\bord${border}`}}`;
    return `Dialogue: 0,0:00:00.00,${end},${style},,0,0,0,,${tags}${it.lines.map(clean).join("\\N")}`;
  });
  const ass = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${W}`,
    `PlayResY: ${H}`,
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Text,Inter ExtraBold,48,&H00FFFFFF,&H00FFFFFF,&H1A000000,&H00000000,0,0,0,0,100,100,0,0,1,3,0,5,10,10,10,1",
    "Style: Boxed,Inter ExtraBold,48,&H00FFFFFF,&H00FFFFFF,&H73000000,&H73000000,0,0,0,0,100,100,0,0,3,12,0,5,10,10,10,1",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...dialogue,
    "",
  ].join("\n");
  const file = `${prefix}.ass`;
  fs.writeFileSync(path.join(workDir, file), ass);
  return `ass=${file}:fontsdir=fonts`;
}

/** Fills the frame with a clip, or a still with a slow push-in (Ken Burns). */
export function pictureFilter(isImage: boolean, W: number, H: number, fpsExpr: string, frames: number): string {
  if (!isImage) return `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,fps=${fpsExpr},format=yuv420p`;
  return (
    `scale=${W * 2}:${H * 2}:force_original_aspect_ratio=increase,crop=${W * 2}:${H * 2},` +
    `zoompan=z='min(zoom+0.0011,1.12)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${W}x${H}:fps=${fpsExpr},setsar=1,format=yuv420p`
  );
}

export async function renderBlueprint(bp: VideoBlueprint, opts: RenderOptions): Promise<RenderResult> {
  const ff = findFfmpeg();
  if (!ff) throw new FfmpegError(FFMPEG_MISSING);
  const quality = opts.quality ?? "standard";
  const { width: W, height: H } = outputSize(bp.settings.aspectRatio, quality);
  const rate = frameRate(bp.settings.fps);
  const fpsExpr = `${rate.rateNum}/${rate.rateDen}`;
  const captions = opts.captions !== false;
  const titles = opts.titles !== false;
  const warnings: string[] = [];
  const enc = ENCODE[quality];
  const videoCodec = ff.h264
    ? ["-c:v", "libx264", "-preset", enc.preset, "-crf", String(enc.crf), "-pix_fmt", "yuv420p"]
    : ["-c:v", "mpeg4", "-q:v", quality === "draft" ? "6" : "3", "-pix_fmt", "yuv420p"];
  if (!ff.h264) warnings.push("libx264 not available in this ffmpeg; encoded with mpeg4 instead.");

  const workDir = opts.workDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "va-render-"));
  fs.mkdirSync(workDir, { recursive: true });
  const font = opts.fontFile ?? findFont();
  const forced = process.env.VA_TEXT_ENGINE as TextEngine | undefined;
  const engine: TextEngine | null =
    forced && (forced === "ass" ? ff.ass : ff.drawtext) ? forced : ff.drawtext ? "drawtext" : ff.ass ? "ass" : null;
  const textOn = Boolean(font) && Boolean(engine) && (captions || titles);
  if ((captions || titles) && !textOn) {
    warnings.push(engine ? "No font found for captions (set VA_FONT); rendered without text." : "This ffmpeg has neither drawtext nor libass; rendered without text.");
  }
  if (textOn) {
    fs.copyFileSync(font!, path.join(workDir, "font.otf"));
    fs.mkdirSync(path.join(workDir, "fonts"), { recursive: true });
    fs.copyFileSync(font!, path.join(workDir, "fonts", path.basename(font!)));
  }

  let sourceProbe: MediaProbe | null = null;
  if (opts.sourcePath) {
    sourceProbe = await probeMedia(opts.sourcePath);
    if (!sourceProbe.hasVideo) warnings.push("Source footage has no video stream; A-roll shots fall back to cards.");
  }
  const needsSource = bp.segments.some((s) => s.sourceInSec !== null && !s.media);
  if (needsSource && !opts.sourcePath) {
    warnings.push(
      `This cut uses source footage${bp.sourceMedia ? ` (${bp.sourceMedia.name})` : ""} but no source file was given, so A-roll shots render as cards. Pass the footage (source / --source).`,
    );
  }

  const fontSize = Math.round(Math.min(W, H) * 0.062);
  const titleSize = Math.round(Math.min(W, H) * 0.07);
  const cardSize = Math.round(Math.min(W, H) * 0.075);
  const maxChars = Math.max(12, Math.floor((W * 0.86) / (fontSize * 0.56)));
  const vertical = H > W;
  const captionY = Math.round(H * (vertical ? 0.7 : 0.8));
  const titleY = Math.round(H * (vertical ? 0.14 : 0.12));
  const progress = (done: number, message: string) =>
    opts.onProgress?.({ stage: "render", done, total: bp.segments.length + 1, message });

  const rendered: RenderedSegment[] = [];
  const clipFiles: string[] = [];

  for (const seg of bp.segments) {
    if (opts.signal?.aborted) throw new FfmpegError("Render cancelled.");
    progress(seg.index, `Shot ${seg.index + 1}/${bp.segments.length}`);
    const frames = seg.durationFrames;
    const dur = (frames * rate.rateDen) / rate.rateNum;
    const durStr = dur.toFixed(6);
    // Bound every input: infinite sources (lavfi, looped clips) otherwise keep ffmpeg running.
    const inputLen = (dur + 0.5).toFixed(3);
    const inputs: string[] = [];
    let n = 0;
    const filters: string[] = [];
    let picture: RenderedSegment["picture"] = "card";
    let pictureFile: string | undefined;
    let isImage = false;

    // ---- picture source
    let mediaPath: string | undefined;
    if (seg.media && opts.resolveMedia) {
      try {
        mediaPath = await opts.resolveMedia(seg.media);
        picture = "media";
      } catch (err) {
        warnings.push(`${seg.id}: could not use media "${seg.media}" (${err instanceof Error ? err.message : err}).`);
      }
    }
    if (!mediaPath && seg.broll) {
      mediaPath = findBrollFile(opts.brollDir, seg.id);
      if (mediaPath) picture = "broll_dir";
    }
    const aroll = seg.sourceInSec !== null && opts.sourcePath && sourceProbe?.hasVideo;
    let vIn = -1;
    if (mediaPath) {
      let probe: MediaProbe | null = null;
      try {
        probe = await probeMedia(mediaPath);
      } catch (err) {
        warnings.push(`${seg.id}: ${err instanceof Error ? err.message : err}; using a card instead.`);
      }
      if (probe?.hasVideo) {
        isImage = probe.isImage;
        if (isImage) {
          inputs.push("-i", mediaPath);
          picture = picture === "media" ? "image" : picture;
        } else {
          const from = opts.mediaStart?.get(seg.id) ?? 0;
          inputs.push("-stream_loop", "-1", ...(from > 0 ? ["-ss", String(from)] : []), "-t", inputLen, "-i", mediaPath);
        }
        vIn = n++;
        pictureFile = mediaPath;
      } else {
        picture = "card";
      }
    }
    if (vIn === -1 && aroll) {
      inputs.push("-ss", String(seg.sourceInSec), "-t", durStr, "-i", opts.sourcePath!);
      vIn = n++;
      picture = "a_roll";
      pictureFile = opts.sourcePath;
    }
    if (vIn === -1) {
      inputs.push("-f", "lavfi", "-t", inputLen, "-i", `color=c=0x0f172a:s=${W}x${H}:r=${fpsExpr}`);
      vIn = n++;
      picture = "card";
    }

    // ---- audio source
    let audio: RenderedSegment["audio"] = "silence";
    let aIn = -1;
    if (seg.sourceInSec !== null && opts.sourcePath && sourceProbe?.hasAudio) {
      if (picture === "a_roll") aIn = vIn;
      else {
        inputs.push("-ss", String(seg.sourceInSec), "-t", durStr, "-i", opts.sourcePath);
        aIn = n++;
      }
      audio = "source";
    } else if (opts.voiceover?.get(seg.id)) {
      inputs.push("-i", opts.voiceover.get(seg.id)!);
      aIn = n++;
      audio = "voiceover";
    }
    if (aIn === -1) {
      inputs.push("-f", "lavfi", "-t", inputLen, "-i", "anullsrc=r=48000:cl=stereo");
      aIn = n++;
    }

    // ---- picture filters
    let v: string;
    if (picture === "card") {
      v = `[${vIn}:v]format=yuv420p,setsar=1`;
    } else {
      v = `[${vIn}:v]${pictureFilter(isImage, W, H, fpsExpr, frames)}`;
    }

    if (textOn) {
      const text: TextItem[] = [];
      const same = (a: string, b: string) => a.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "") === b.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
      const showTitle = titles && Boolean(seg.onScreenText) && !(captions && same(seg.onScreenText, seg.segment));
      if (picture === "card") {
        const head = seg.onScreenText && titles && !same(seg.onScreenText, seg.segment) ? wrapText(seg.onScreenText.toUpperCase(), Math.floor(maxChars * 0.85), 2) : [];
        if (head.length) text.push({ lines: head, fontSize: cardSize, centerY: H * 0.3, color: "facc15" });
        text.push({ lines: wrapText(seg.segment, Math.floor(maxChars * 0.85), 5), fontSize: cardSize, centerY: H * 0.52, color: "ffffff" });
        text.push({
          lines: wrapText(`B-roll: ${seg.visualConcept}`, Math.floor(maxChars * 1.7), 2),
          fontSize: Math.round(fontSize * 0.5),
          centerY: H * 0.86,
          color: "94a3b8",
        });
      } else {
        if (showTitle) text.push({ lines: wrapText(seg.onScreenText.toUpperCase(), maxChars, 2), fontSize: titleSize, centerY: titleY, color: "facc15", box: true });
        if (captions) text.push({ lines: wrapText(seg.segment, maxChars, 3), fontSize, centerY: captionY, color: "ffffff" });
      }
      const tf = textFilter(text, engine!, `s${seg.index}`, workDir, W, H, dur);
      if (tf) v += "," + tf;
    }
    filters.push(`${v}[v]`);
    filters.push(`[${aIn}:a]aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo,apad,atrim=0:${durStr},asetpts=N/SR/TB[a]`);

    const clip = `seg_${String(seg.index).padStart(4, "0")}.mkv`;
    await runFfmpeg(
      [
        ...inputs,
        "-filter_complex",
        filters.join(";"),
        "-map",
        "[v]",
        "-map",
        "[a]",
        "-frames:v",
        String(frames),
        "-t",
        durStr,
        "-r",
        fpsExpr,
        ...videoCodec,
        "-g",
        String(Math.max(1, Math.round(rate.fps * 2))),
        "-c:a",
        "pcm_s16le",
        clip,
      ],
      { cwd: workDir, signal: opts.signal },
    );
    clipFiles.push(clip);
    rendered.push({ id: seg.id, index: seg.index, picture, audio, file: pictureFile });
  }

  // ---- join
  progress(bp.segments.length, "Joining shots");
  fs.writeFileSync(path.join(workDir, "list.txt"), clipFiles.map((f) => `file '${f}'`).join("\n") + "\n");
  const out = path.resolve(opts.outputPath);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const joinArgs = ["-f", "concat", "-safe", "0", "-i", "list.txt"];
  if (opts.musicPath) {
    const vol = Math.max(0, Math.min(1, opts.musicVolume ?? 0.12));
    joinArgs.push(
      "-stream_loop",
      "-1",
      "-i",
      path.resolve(opts.musicPath),
      "-filter_complex",
      `[1:a]aresample=48000,volume=${vol}[m];[0:a][m]amix=inputs=2:duration=first:dropout_transition=0,volume=2[a]`,
      "-map",
      "0:v",
      "-map",
      "[a]",
    );
  }
  await runFfmpeg(
    [...joinArgs, "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-metadata", `title=${bp.title}`, out],
    { cwd: workDir, signal: opts.signal },
  );
  progress(bp.segments.length + 1, "Done");

  if (!opts.keepWorkDir && !opts.workDir) fs.rmSync(workDir, { recursive: true, force: true });
  return {
    path: out,
    width: W,
    height: H,
    fps: rate.fps,
    durationSec: Math.round(((bp.totalFrames * rate.rateDen) / rate.rateNum) * 1000) / 1000,
    bytes: fs.statSync(out).size,
    segments: rendered,
    warnings,
  };
}

/** Segments that would get a card because nothing visual is available for them. */
export function segmentsMissingVisuals(bp: VideoBlueprint, brollDir?: string, hasSource = false): AssetSegment[] {
  return bp.segments.filter((s) => !s.media && !(s.broll && findBrollFile(brollDir, s.id)) && !(s.sourceInSec !== null && hasSource));
}
