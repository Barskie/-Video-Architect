/**
 * yt-dlp wrapper: searches YouTube and pulls short sections of web videos
 * (YouTube, Vimeo, TikTok, X, archive.org… anything yt-dlp supports).
 *
 * yt-dlp is a separate program. We look for YTDLP_PATH, then PATH, then the copy
 * `install-ytdlp` puts in ~/.video-architect/bin. YouTube also needs a JavaScript
 * runtime; the Node running this app is offered to it (needs Node 22+).
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findFfmpeg } from "./ffmpeg";

export class YtDlpError extends Error {
  constructor(
    message: string,
    readonly code: "YTDLP_MISSING" | "PULL_FAILED",
  ) {
    super(message);
    this.name = "YtDlpError";
  }
}

export const YTDLP_MISSING =
  "yt-dlp was not found; it is needed for YouTube and other web videos. Run `npx -y github:Barskie/-Video-Architect install-ytdlp` " +
  "(or macOS: `brew install yt-dlp`, Windows: `winget install yt-dlp`, anywhere: `pip install -U \"yt-dlp[default]\"`), or set YTDLP_PATH.";

const exe = process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";

export function ytDlpInstallPath(): string {
  const home = process.env.VA_HOME ? path.resolve(process.env.VA_HOME) : path.join(os.homedir(), ".video-architect");
  return path.join(home, "bin", exe);
}

export interface YtDlpInfo {
  path: string;
  version: string;
}

let cached: { key: string; info: YtDlpInfo } | undefined;

export function findYtDlp(): YtDlpInfo | null {
  const key = `${process.env.YTDLP_PATH ?? ""}|${process.env.PATH ?? ""}`;
  if (cached?.key === key) return cached.info;
  for (const candidate of [process.env.YTDLP_PATH, "yt-dlp", ytDlpInstallPath()]) {
    if (!candidate) continue;
    const r = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 20_000 });
    if (r.status === 0 && r.stdout.trim()) {
      cached = { key, info: { path: candidate, version: r.stdout.trim() } };
      return cached.info;
    }
  }
  return null; // not cached, so installing it later is noticed
}

/** Turns yt-dlp's stderr into something a person can act on. */
function explain(stderr: string): string {
  const line = stderr.split("\n").filter((l) => /ERROR/i.test(l)).pop()?.replace(/^ERROR:\s*/, "").trim() || stderr.trim().split("\n").pop() || "unknown error";
  if (/confirm you.?re not a bot|HTTP Error 429/i.test(stderr)) {
    return "YouTube refused this computer (it often blocks cloud servers). Try again from your own computer, or use another source (Pexels, Pixabay, Giphy, Wikimedia).";
  }
  if (/JavaScript runtime|n challenge|nsig|Requested format is not available/i.test(stderr)) {
    return `${line.slice(0, 250)} — update yt-dlp (\`install-ytdlp\`) and use Node 22+ or install Deno; YouTube needs a JavaScript runtime.`;
  }
  return line.slice(0, 400);
}

function run(args: string[], timeoutMs: number, cwd?: string): Promise<string> {
  const bin = findYtDlp();
  if (!bin) return Promise.reject(new YtDlpError(YTDLP_MISSING, "YTDLP_MISSING"));
  return new Promise((resolve, reject) => {
    const child = spawn(bin.path, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-50_000)));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new YtDlpError(`Could not start yt-dlp: ${err.message}`, "PULL_FAILED"));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (signal === "SIGKILL") return reject(new YtDlpError("yt-dlp took too long and was stopped.", "PULL_FAILED"));
      if (code === 0) return resolve(stdout);
      reject(new YtDlpError(explain(stderr), "PULL_FAILED"));
    });
  });
}

/** Options for every call. A shared server ignores any yt-dlp config on the machine. */
function baseArgs(trusted: boolean): string[] {
  const args = ["--no-warnings", "--no-progress", "--no-playlist"];
  if (!trusted) args.push("--ignore-config");
  if (Number(process.versions.node.split(".")[0]) >= 22) args.push("--js-runtimes", `node:${process.execPath}`);
  return args;
}

export interface WebVideoInfo {
  id?: string;
  title?: string;
  channel?: string;
  uploader?: string;
  license?: string;
  webpage_url?: string;
  url?: string;
  duration?: number;
  extractor_key?: string;
  view_count?: number;
  thumbnails?: { url: string; width?: number; height?: number }[];
}

/** YouTube search. creativeCommons=true uses YouTube's own Creative Commons filter. */
export async function searchYouTube(query: string, limit: number, creativeCommons: boolean, trusted: boolean): Promise<WebVideoInfo[]> {
  const target = creativeCommons
    ? `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIwAQ%253D%253D`
    : `ytsearch${limit}:${query}`;
  const args = baseArgs(trusted).filter((a) => a !== "--no-playlist");
  const out = await run([...args, "--flat-playlist", "--playlist-end", String(limit), "-J", "--", target], 60_000);
  const data = JSON.parse(out) as { entries?: WebVideoInfo[] };
  return (data.entries ?? []).filter((e) => e?.id && /^[\w-]{11}$/.test(e.id));
}

export interface PulledVideo {
  /** Temp directory holding the file; the caller removes it. */
  dir: string;
  path: string;
  info: WebVideoInfo;
}

/** Downloads one section of a web video (or, with proxy, the whole thing at the lowest resolution). */
export async function pullWebVideo(
  url: string,
  opts: { startSec?: number; durationSec?: number; proxy?: boolean; maxProxySec?: number; trusted: boolean; maxMb?: number },
): Promise<PulledVideo> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "va-pull-"));
  const args = [
    ...baseArgs(opts.trusted),
    "--no-simulate",
    "--print",
    "%(.{id,title,channel,uploader,license,webpage_url,duration,extractor_key})j",
    "--max-filesize",
    `${opts.maxMb ?? 500}M`,
    "--match-filters",
    opts.proxy ? `!is_live & duration <=? ${opts.maxProxySec ?? 1800}` : "!is_live",
    "-o",
    path.join(dir, "clip.%(ext)s"),
  ];
  const ff = findFfmpeg();
  if (ff && path.isAbsolute(ff.path)) args.push("--ffmpeg-location", ff.path);
  if (opts.proxy) args.push("-f", "wv*[height>=140][ext=mp4]/wv*[height>=140]/w");
  else {
    args.push("-f", "bv*[height<=1080][vcodec^=avc1]+ba/bv*[height<=1080]+ba/b[height<=1080]/b", "--merge-output-format", "mp4");
    if (opts.durationSec) {
      const start = opts.startSec ?? 0;
      args.push("--download-sections", `*${start}-${start + opts.durationSec}`, "--force-keyframes-at-cuts");
    }
  }
  try {
    const out = await run([...args, "--", url], opts.proxy ? 180_000 : 300_000);
    const file = fs.readdirSync(dir).find((f) => f.startsWith("clip.") && !/\.(part|ytdl|json)$/.test(f));
    if (!file) {
      throw new YtDlpError(
        opts.proxy
          ? `Nothing was downloaded: the video may be live or longer than ${Math.round((opts.maxProxySec ?? 1800) / 60)} minutes. Pull a section with startSec instead.`
          : "Nothing was downloaded: the video may be live or over the size limit.",
        "PULL_FAILED",
      );
    }
    const line = out.trim().split("\n").find((l) => l.startsWith("{"));
    return { dir, path: path.join(dir, file), info: line ? (JSON.parse(line) as WebVideoInfo) : {} };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

const RELEASE = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";

export function ytDlpAsset(platform = process.platform, arch = process.arch): string {
  if (platform === "win32") return "yt-dlp.exe";
  if (platform === "darwin") return "yt-dlp_macos";
  return arch === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";
}

/** Downloads the official yt-dlp program and checks it against the release's SHA-256 list. */
export async function installYtDlp(fetchImpl: typeof fetch = fetch, target = ytDlpInstallPath()): Promise<{ path: string; sha256: string }> {
  const asset = ytDlpAsset();
  const get = async (name: string) => {
    const res = await fetchImpl(`${RELEASE}/${name}`, { signal: AbortSignal.timeout(180_000) });
    if (!res.ok) throw new YtDlpError(`Downloading ${name} failed (HTTP ${res.status}).`, "PULL_FAILED");
    return Buffer.from(await res.arrayBuffer());
  };
  const sums = (await get("SHA2-256SUMS")).toString("utf8");
  const expected = sums.split("\n").map((l) => l.trim().split(/\s+/)).find(([, name]) => name === asset)?.[0];
  if (!expected) throw new YtDlpError(`No checksum published for ${asset}.`, "PULL_FAILED");
  const data = await get(asset);
  const actual = crypto.createHash("sha256").update(data).digest("hex");
  if (actual !== expected) throw new YtDlpError("The downloaded yt-dlp doesn't match its published checksum; not installed.", "PULL_FAILED");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o755 });
  fs.renameSync(tmp, target);
  cached = undefined;
  return { path: target, sha256: actual };
}
