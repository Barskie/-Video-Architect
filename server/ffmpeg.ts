/**
 * Locates and runs ffmpeg. Order: FFMPEG_PATH, `ffmpeg` on PATH, then the
 * optional `ffmpeg-static` package (installed automatically by npm where it
 * can download a binary).
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";

export interface FfmpegInfo {
  path: string;
  version: string;
  /** libx264 available (otherwise we fall back to mpeg4). */
  h264: boolean;
  drawtext: boolean;
  /** libass `ass` filter (caption fallback when drawtext is missing). */
  ass: boolean;
}

let cached: FfmpegInfo | null | undefined;

function probeBinary(bin: string): FfmpegInfo | null {
  const v = spawnSync(bin, ["-hide_banner", "-version"], { encoding: "utf8", timeout: 10_000 });
  if (v.status !== 0 || !v.stdout) return null;
  const enc = spawnSync(bin, ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 10_000 }).stdout ?? "";
  const filters = spawnSync(bin, ["-hide_banner", "-filters"], { encoding: "utf8", timeout: 10_000 }).stdout ?? "";
  return {
    path: bin,
    version: (v.stdout.match(/ffmpeg version (\S+)/) ?? [])[1] ?? "unknown",
    h264: /\blibx264\b/.test(enc),
    drawtext: /\bdrawtext\b/.test(filters),
    ass: /^\s*\S+\s+ass\s/m.test(filters),
  };
}

export function findFfmpeg(refresh = false): FfmpegInfo | null {
  if (cached !== undefined && !refresh) return cached;
  const candidates: string[] = [];
  if (process.env.FFMPEG_PATH) candidates.push(process.env.FFMPEG_PATH);
  candidates.push("ffmpeg");
  try {
    const req = createRequire(import.meta.url);
    const p = req("ffmpeg-static") as string | null;
    if (p && fs.existsSync(p)) candidates.push(p);
  } catch {
    // optional dependency not installed
  }
  cached = null;
  for (const c of candidates) {
    const info = probeBinary(c);
    if (info) {
      cached = info;
      break;
    }
  }
  return cached;
}

export class FfmpegError extends Error {
  constructor(
    message: string,
    readonly stderr = "",
  ) {
    super(message);
    this.name = "FfmpegError";
  }
}

/** Runs ffmpeg with args; rejects with the tail of stderr on failure. */
export function runFfmpeg(args: string[], opts: { cwd?: string; signal?: AbortSignal; ffmpeg?: string } = {}): Promise<string> {
  const bin = opts.ffmpeg ?? findFfmpeg()?.path;
  if (!bin) return Promise.reject(new FfmpegError(FFMPEG_MISSING));
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["-hide_banner", "-nostdin", "-y", ...args], { cwd: opts.cwd, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    const onAbort = () => child.kill("SIGKILL");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => reject(new FfmpegError(`Could not start ffmpeg: ${err.message}`)));
    child.on("close", (code) => {
      opts.signal?.removeEventListener("abort", onAbort);
      if (opts.signal?.aborted) return reject(new FfmpegError("Render cancelled."));
      if (code === 0) return resolve(stderr);
      const tail = stderr.trim().split("\n").slice(-6).join("\n");
      reject(new FfmpegError(`ffmpeg exited with code ${code}: ${tail}`, stderr));
    });
  });
}

export interface MediaProbe {
  durationSec: number | null;
  width: number | null;
  height: number | null;
  hasVideo: boolean;
  hasAudio: boolean;
  /** Single still image (png/jpg/webp...). */
  isImage: boolean;
}

/** Reads basic stream info by parsing `ffmpeg -i` output (no ffprobe needed). */
export async function probeMedia(file: string): Promise<MediaProbe> {
  const bin = findFfmpeg()?.path;
  if (!bin) throw new FfmpegError(FFMPEG_MISSING);
  const out = spawnSync(bin, ["-hide_banner", "-i", file], { encoding: "utf8", timeout: 30_000 }).stderr ?? "";
  if (/Invalid data found|No such file|could not find codec/i.test(out) && !/Stream #/.test(out)) {
    throw new FfmpegError(`Not a readable media file: ${file}`);
  }
  const d = out.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
  const durationSec = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : null;
  const videoLine = out.split("\n").find((l) => /Stream #.*Video:/.test(l)) ?? "";
  const dims = videoLine.match(/, (\d{2,5})x(\d{2,5})[\s,[]/);
  const isImage =
    /Video: (png|mjpeg|webp|bmp|tiff|gif|jpegls|jpeg2000)/.test(videoLine) && (durationSec === null || durationSec <= 0.05 || /image2|png_pipe|jpeg_pipe|webp_pipe/.test(out));
  return {
    durationSec,
    width: dims ? Number(dims[1]) : null,
    height: dims ? Number(dims[2]) : null,
    hasVideo: Boolean(videoLine),
    hasAudio: /Stream #.*Audio:/.test(out),
    isImage,
  };
}

export const FFMPEG_MISSING =
  "ffmpeg was not found. Install it (macOS: `brew install ffmpeg`, Ubuntu: `sudo apt install ffmpeg`, Windows: `winget install ffmpeg`) or set FFMPEG_PATH.";
