/**
 * Clip finder: real footage for B-roll instead of generated clips.
 *
 *   find  → search sources, returns candidates with a stable `ref` ("pexels:123")
 *   look  → a contact sheet of timestamped frames (agents can see images, not video)
 *   pull  → download, trim, and store in the media library with its credit line
 *
 * Sources: pexels, pixabay, giphy (free API keys), wikimedia, nasa (no key),
 * youtube (yt-dlp). pull also takes any https link: a media file, or a page
 * yt-dlp understands (Vimeo, TikTok, X, archive.org…).
 *
 * Every candidate carries `rights`:
 *   free    use it freely (stock licence, public domain)
 *   credit  Creative Commons: reuse is allowed, credit the author
 *   check   someone else's work; the user decides whether they may use it
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { envKey } from "./env";
import { findFfmpeg, FfmpegError, probeMedia, runFfmpeg } from "./ffmpeg";
import { MEDIA_EXTENSIONS, isMediaId, type MediaCredit, type MediaRecord, type MediaStore } from "./media";
import { findFont } from "./render";
import { assertPublicHost, downloadVideo } from "./video";
import { findYtDlp, pullWebVideo, searchYouTube, type WebVideoInfo } from "./ytdlp";

export const CLIP_SOURCES = ["pexels", "pixabay", "giphy", "youtube", "wikimedia", "nasa"] as const;
export type ClipSource = (typeof CLIP_SOURCES)[number];
export type Rights = MediaCredit["rights"];
export type Orientation = "landscape" | "portrait" | "square";

export interface ClipCandidate {
  /** Pass this to pull/look. */
  ref: string;
  source: ClipSource;
  title: string;
  kind: "video" | "image";
  durationSec: number | null;
  width: number | null;
  height: number | null;
  thumbnail: string | null;
  page: string;
  author: string | null;
  license: string;
  licenseUrl?: string;
  rights: Rights;
}

/** A candidate plus where its file is (sources that serve files directly). */
interface Resolved extends ClipCandidate {
  file: string;
  /** Smaller versions, for when the best one is over the size limit. */
  smaller?: string[];
}

export interface FindRequest {
  query: string;
  sources?: ClipSource[];
  kind?: "video" | "image";
  orientation?: Orientation;
  /** any (default) or reusable: only free/credit results. */
  rights?: "any" | "reusable";
  limit?: number;
}

export interface FindResult {
  query: string;
  clips: ClipCandidate[];
  /** Sources that were skipped or failed, and why. */
  skipped: { source: ClipSource; reason: string }[];
}

export class ClipError extends Error {
  constructor(
    message: string,
    readonly code: "INVALID_INPUT" | "NOT_FOUND" | "CLIP_SOURCE_UNAVAILABLE" | "PULL_FAILED",
  ) {
    super(message);
    this.name = "ClipError";
  }
}

const KEY_HELP: Partial<Record<ClipSource, { env: string; where: string }>> = {
  pexels: { env: "PEXELS_API_KEY", where: "pexels.com/api" },
  pixabay: { env: "PIXABAY_API_KEY", where: "pixabay.com/api/docs" },
  giphy: { env: "GIPHY_API_KEY", where: "developers.giphy.com" },
};

/** Which sources work right now, and what the others need. */
export function clipSourceStatus(env: NodeJS.ProcessEnv = process.env): { source: ClipSource; ready: boolean; needs?: string }[] {
  return CLIP_SOURCES.map((source) => {
    const key = KEY_HELP[source];
    if (key && !envKey(env[key.env])) return { source, ready: false, needs: `${key.env} (free at ${key.where}; save it with \`setup ${key.env}\`)` };
    if (source === "youtube" && !findYtDlp()) return { source, ready: false, needs: "yt-dlp (run `install-ytdlp`)" };
    return { source, ready: true };
  });
}

// ------------------------------------------------------------- helpers

const UA = "clip-finder/1.0";
const TIMEOUT = 20_000;

async function getJson<T>(f: typeof fetch, url: string, label: string, headers: Record<string, string> = {}): Promise<T> {
  let res: Response;
  try {
    const ask = () => f(url, { headers: { "User-Agent": UA, Accept: "application/json", ...headers }, signal: AbortSignal.timeout(TIMEOUT) });
    res = await ask();
    // Told to slow down: wait as long as it asks (briefly), then try once more.
    const wait = Number(res.headers.get("retry-after"));
    if (res.status === 429 && wait > 0 && wait <= 5) {
      await new Promise((r) => setTimeout(r, wait * 1000 + 250));
      res = await ask();
    }
  } catch (err) {
    throw new ClipError(`${label} could not be reached (${err instanceof Error ? err.message : err}).`, "PULL_FAILED");
  }
  if (res.status === 401 || res.status === 403) throw new ClipError(`${label} refused the request (HTTP ${res.status}). Check the API key.`, "CLIP_SOURCE_UNAVAILABLE");
  if (res.status === 429) throw new ClipError(`${label} is limiting requests from this address (common on cloud servers). Try later, from your own computer, or use another source.`, "PULL_FAILED");
  if (!res.ok) throw new ClipError(`${label} answered HTTP ${res.status}.`, "PULL_FAILED");
  return (await res.json()) as T;
}

const text = (html: unknown) =>
  String(html ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&(?:quot|#34);/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();

const https = (url: string) => encodeURI(decodeURI(url)).replace(/^http:/, "https:");

/** The rendition closest to 1080p without going far over it. */
function bestRendition<T extends { width: number; height: number }>(files: T[]): T | undefined {
  const short = (f: T) => Math.min(f.width, f.height);
  const ok = files.filter((f) => short(f) <= 1100).sort((a, b) => short(b) - short(a));
  return ok[0] ?? [...files].sort((a, b) => short(a) - short(b))[0];
}

function orientationOf(c: { width: number | null; height: number | null }): Orientation | null {
  if (!c.width || !c.height) return null;
  const r = c.width / c.height;
  return r > 1.1 ? "landscape" : r < 0.9 ? "portrait" : "square";
}

function requireKey(source: ClipSource, env: NodeJS.ProcessEnv): string {
  const help = KEY_HELP[source]!;
  const key = envKey(env[help.env]);
  if (!key) throw new ClipError(`${source} needs ${help.env} (free at ${help.where}).`, "CLIP_SOURCE_UNAVAILABLE");
  return key;
}

// ------------------------------------------------------------- sources

interface Api {
  fetch: typeof fetch;
  env: NodeJS.ProcessEnv;
}

interface PexelsVideo {
  id: number;
  width: number;
  height: number;
  duration: number;
  url: string;
  image?: string;
  user?: { name?: string };
  video_files: { width: number | null; height: number | null; link: string; file_type?: string }[];
}
interface PexelsPhoto {
  id: number;
  width: number;
  height: number;
  url: string;
  alt?: string;
  photographer?: string;
  src: { large2x?: string; original: string; medium?: string };
}

function fromPexels(v: PexelsVideo): Resolved | null {
  const files = v.video_files.filter((f): f is { width: number; height: number; link: string } => Boolean(f.width && f.height) && (f.file_type ?? "video/mp4") === "video/mp4");
  const file = bestRendition(files);
  if (!file) return null;
  const slug = v.url.replace(/\/$/, "").split("/").pop()?.replace(/-?\d+$/, "").replace(/-/g, " ").trim();
  return {
    ref: `pexels:${v.id}`,
    source: "pexels",
    title: slug || `Pexels video ${v.id}`,
    kind: "video",
    durationSec: v.duration,
    width: file.width,
    height: file.height,
    thumbnail: v.image ?? null,
    page: v.url,
    author: v.user?.name ?? null,
    license: "Pexels License",
    licenseUrl: "https://www.pexels.com/license/",
    rights: "free",
    file: file.link,
  };
}

function fromPexelsPhoto(p: PexelsPhoto): Resolved {
  return {
    ref: `pexels:photo-${p.id}`,
    source: "pexels",
    title: p.alt || `Pexels photo ${p.id}`,
    kind: "image",
    durationSec: null,
    width: p.width,
    height: p.height,
    thumbnail: p.src.medium ?? null,
    page: p.url,
    author: p.photographer ?? null,
    license: "Pexels License",
    licenseUrl: "https://www.pexels.com/license/",
    rights: "free",
    file: p.src.large2x ?? p.src.original,
  };
}

interface PixabayHit {
  id: number;
  pageURL: string;
  tags: string;
  duration?: number;
  user?: string;
  videos?: Record<string, { url: string; width: number; height: number; thumbnail?: string }>;
  largeImageURL?: string;
  webformatURL?: string;
  imageWidth?: number;
  imageHeight?: number;
}

function fromPixabay(h: PixabayHit): Resolved | null {
  const base = {
    source: "pixabay" as const,
    title: h.tags || `Pixabay ${h.id}`,
    page: h.pageURL,
    author: h.user ?? null,
    license: "Pixabay Content License",
    licenseUrl: "https://pixabay.com/service/license-summary/",
    rights: "free" as const,
  };
  if (h.videos) {
    const file = bestRendition(Object.values(h.videos).filter((v) => v.url && v.width && v.height));
    if (!file) return null;
    return { ...base, ref: `pixabay:${h.id}`, kind: "video", durationSec: h.duration ?? null, width: file.width, height: file.height, thumbnail: file.thumbnail ?? null, file: file.url };
  }
  if (!h.largeImageURL) return null;
  return { ...base, ref: `pixabay:photo-${h.id}`, kind: "image", durationSec: null, width: h.imageWidth ?? null, height: h.imageHeight ?? null, thumbnail: h.webformatURL ?? null, file: h.largeImageURL };
}

interface GiphyGif {
  id: string;
  title?: string;
  url: string;
  username?: string;
  source_tld?: string;
  images: Record<string, { mp4?: string; url?: string; width?: string; height?: string } | undefined>;
}

function fromGiphy(g: GiphyGif): Resolved | null {
  const file = [g.images.original_mp4, g.images.original, g.images.fixed_height].find((r) => r?.mp4);
  if (!file?.mp4) return null;
  return {
    ref: `giphy:${g.id}`,
    source: "giphy",
    title: g.title || `Giphy ${g.id}`,
    kind: "video",
    durationSec: null,
    width: Number(file.width) || null,
    height: Number(file.height) || null,
    thumbnail: g.images.original_still?.url ?? g.images.fixed_height_still?.url ?? null,
    page: g.url,
    author: g.username || g.source_tld || null,
    license: "Giphy: the clip's owner keeps the rights",
    rights: "check",
    file: file.mp4,
  };
}

interface CommonsPage {
  pageid: number;
  title: string;
  index?: number;
  videoinfo?: CommonsInfo[];
  imageinfo?: CommonsInfo[];
}
interface CommonsInfo {
  url: string;
  thumburl?: string;
  descriptionurl: string;
  width: number;
  height: number;
  duration?: number;
  mime?: string;
  extmetadata?: Record<string, { value: unknown } | undefined>;
  derivatives?: { src: string; width: number; height: number; type?: string; transcodekey?: string }[];
}

function commonsRights(license: string): Rights {
  if (/public domain|cc0|\bpdm\b|no restrictions/i.test(license)) return "free";
  if (/^cc[ -]by/i.test(license) && !/\b(nc|nd)\b/i.test(license)) return "credit";
  return "check";
}

function fromCommons(p: CommonsPage): Resolved | null {
  const info = p.videoinfo?.[0] ?? p.imageinfo?.[0];
  if (!info) return null;
  const isVideo = info.duration !== undefined && info.duration > 0;
  if (!isVideo && !/^image\/(png|jpeg|webp)$/.test(info.mime ?? "")) return null;
  const meta = (k: string) => text(info.extmetadata?.[k]?.value);
  const license = meta("LicenseShortName") || "See file page";
  // Transcodes are listed with the original's size in some cases; the key ("1080p.vp9.webm") is reliable.
  const transcodes = (info.derivatives ?? []).filter((d) => /webm/.test(d.type ?? "") && !/^\d+p\.(ogv|mpeg4)/.test(d.transcodekey ?? ""));
  const file = isVideo ? bestRendition(transcodes)?.src ?? info.url : info.url;
  return {
    ref: `wikimedia:${p.pageid}`,
    source: "wikimedia",
    title: meta("ObjectName") || p.title.replace(/^File:/, "").replace(/\.\w+$/, ""),
    kind: isVideo ? "video" : "image",
    durationSec: isVideo ? Math.round(info.duration! * 10) / 10 : null,
    width: info.width,
    height: info.height,
    thumbnail: info.thumburl ?? null,
    page: info.descriptionurl,
    author: meta("Artist") || null,
    license,
    licenseUrl: meta("LicenseUrl") || undefined,
    rights: commonsRights(license),
    file,
  };
}

const COMMONS = "https://commons.wikimedia.org/w/api.php?action=query&format=json&formatversion=2&prop=videoinfo&viprop=url|size|mime|extmetadata|derivatives&viurlwidth=640";

interface NasaItem {
  href: string;
  data: { nasa_id: string; title: string; description?: string; media_type: string; secondary_creator?: string; center?: string }[];
  links?: { href: string; rel: string; render?: string }[];
}

function fromNasa(it: NasaItem): Resolved | null {
  const d = it.data?.[0];
  if (!d || (d.media_type !== "video" && d.media_type !== "image")) return null;
  return {
    ref: `nasa:${d.nasa_id}`,
    source: "nasa",
    title: d.title,
    kind: d.media_type,
    durationSec: null,
    width: null,
    height: null,
    thumbnail: it.links?.find((l) => l.render === "image")?.href ? https(it.links.find((l) => l.render === "image")!.href) : null,
    page: `https://images.nasa.gov/details/${encodeURIComponent(d.nasa_id)}`,
    author: d.center ? `NASA/${d.center}` : "NASA",
    license: "NASA media (generally public domain)",
    licenseUrl: "https://www.nasa.gov/nasa-brand-center/images-and-media/",
    rights: "free",
    file: https(it.href), // collection.json: resolved to a media file when pulled
  };
}

async function nasaFiles(api: Api, collection: string, kind: "video" | "image"): Promise<string[]> {
  const files = (await getJson<string[]>(api.fetch, collection, "NASA")).map(https);
  const order = kind === "video" ? [/~large\.mp4$/i, /~medium\.mp4$/i, /~orig\.mp4$/i, /~small\.mp4$/i, /~mobile\.mp4$/i, /\.mp4$/i] : [/~large\.jpg$/i, /~orig\.(jpg|png)$/i, /\.(jpg|png)$/i];
  const found = [...new Set(order.map((re) => files.find((f) => re.test(f))).filter((f): f is string => Boolean(f)))];
  if (!found.length) throw new ClipError("NASA lists no usable file for this item.", "NOT_FOUND");
  return found;
}

function fromYouTube(v: WebVideoInfo, cc: boolean): ClipCandidate {
  const licensed = cc || /creative commons/i.test(v.license ?? "");
  const thumb = [...(v.thumbnails ?? [])].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url;
  return {
    ref: `youtube:${v.id}`,
    source: "youtube",
    title: v.title ?? `YouTube ${v.id}`,
    kind: "video",
    durationSec: v.duration ?? null,
    width: null,
    height: null,
    thumbnail: thumb ?? `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`,
    page: `https://www.youtube.com/watch?v=${v.id}`,
    author: v.channel ?? v.uploader ?? null,
    license: licensed ? "Creative Commons Attribution (YouTube)" : "Standard YouTube License: the uploader keeps the rights",
    ...(licensed ? { licenseUrl: "https://creativecommons.org/licenses/by/3.0/" } : {}),
    rights: licensed ? "credit" : "check",
  };
}

async function search(source: ClipSource, req: Required<Pick<FindRequest, "query" | "kind" | "limit" | "rights">> & FindRequest, api: Api, trusted: boolean): Promise<ClipCandidate[]> {
  const q = encodeURIComponent(req.query.slice(0, 100));
  const n = Math.max(3, Math.min(40, req.limit));
  const image = req.kind === "image";
  const notNull = <T>(x: T | null): x is T => x !== null;
  switch (source) {
    case "pexels": {
      const headers = { Authorization: requireKey(source, api.env) };
      const o = req.orientation ? `&orientation=${req.orientation}` : "";
      if (image) return (await getJson<{ photos: PexelsPhoto[] }>(api.fetch, `https://api.pexels.com/v1/search?query=${q}&per_page=${n}${o}`, "Pexels", headers)).photos.map(fromPexelsPhoto);
      return (await getJson<{ videos: PexelsVideo[] }>(api.fetch, `https://api.pexels.com/v1/videos/search?query=${q}&per_page=${n}${o}`, "Pexels", headers)).videos.map(fromPexels).filter(notNull);
    }
    case "pixabay": {
      const key = requireKey(source, api.env);
      const o = image && req.orientation && req.orientation !== "square" ? `&orientation=${req.orientation === "portrait" ? "vertical" : "horizontal"}` : "";
      const url = `https://pixabay.com/api/${image ? "" : "videos/"}?key=${encodeURIComponent(key)}&q=${q}&per_page=${n}&safesearch=true${o}`;
      return (await getJson<{ hits: PixabayHit[] }>(api.fetch, url, "Pixabay")).hits.map(fromPixabay).filter(notNull);
    }
    case "giphy": {
      const key = requireKey(source, api.env);
      if (image) return [];
      const url = `https://api.giphy.com/v1/gifs/search?api_key=${encodeURIComponent(key)}&q=${encodeURIComponent(req.query.slice(0, 50))}&limit=${n}&rating=pg-13`;
      return (await getJson<{ data: GiphyGif[] }>(api.fetch, url, "Giphy")).data.map(fromGiphy).filter(notNull);
    }
    case "wikimedia": {
      const type = image ? "filetype:bitmap" : "filetype:video";
      const url = `${COMMONS}&generator=search&gsrnamespace=6&gsrlimit=${n}&gsrsearch=${encodeURIComponent(`${type} ${req.query}`)}`;
      const pages = (await getJson<{ query?: { pages?: CommonsPage[] } }>(api.fetch, url, "Wikimedia Commons")).query?.pages ?? [];
      return pages.sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map(fromCommons).filter(notNull);
    }
    case "nasa": {
      const url = `https://images-api.nasa.gov/search?q=${q}&media_type=${req.kind}&page_size=${n}`;
      return (await getJson<{ collection: { items: NasaItem[] } }>(api.fetch, url, "NASA")).collection.items.map(fromNasa).filter(notNull);
    }
    case "youtube": {
      if (image) return [];
      if (!findYtDlp()) throw new ClipError("YouTube needs yt-dlp (run `install-ytdlp`).", "CLIP_SOURCE_UNAVAILABLE");
      if (req.rights === "reusable") return (await searchYouTube(req.query, n, true, trusted)).map((v) => fromYouTube(v, true));
      return (await searchYouTube(req.query, n, false, trusted)).map((v) => fromYouTube(v, false));
    }
  }
}

/** Looks a single candidate up again by its ref, so refs need no server state. */
async function lookup(source: ClipSource, id: string, api: Api): Promise<Resolved> {
  const missing = () => new ClipError(`${source}:${id} was not found.`, "NOT_FOUND");
  const photo = /^photo-(\d+)$/.exec(id)?.[1];
  if ((source === "pexels" || source === "pixabay" || source === "wikimedia") && !photo && !/^\d+$/.test(id)) throw missing();
  let hit: Resolved | null | undefined;
  switch (source) {
    case "pexels": {
      const headers = { Authorization: requireKey(source, api.env) };
      hit = photo
        ? fromPexelsPhoto(await getJson<PexelsPhoto>(api.fetch, `https://api.pexels.com/v1/photos/${photo}`, "Pexels", headers))
        : fromPexels(await getJson<PexelsVideo>(api.fetch, `https://api.pexels.com/v1/videos/videos/${id}`, "Pexels", headers));
      break;
    }
    case "pixabay": {
      const key = encodeURIComponent(requireKey(source, api.env));
      const r = await getJson<{ hits: PixabayHit[] }>(api.fetch, `https://pixabay.com/api/${photo ? "" : "videos/"}?key=${key}&id=${photo ?? id}`, "Pixabay");
      hit = r.hits[0] && fromPixabay(r.hits[0]);
      break;
    }
    case "giphy": {
      const key = encodeURIComponent(requireKey(source, api.env));
      hit = fromGiphy((await getJson<{ data: GiphyGif }>(api.fetch, `https://api.giphy.com/v1/gifs/${encodeURIComponent(id)}?api_key=${key}`, "Giphy")).data);
      break;
    }
    case "wikimedia": {
      const page = (await getJson<{ query?: { pages?: CommonsPage[] } }>(api.fetch, `${COMMONS}&pageids=${id}`, "Wikimedia Commons")).query?.pages?.[0];
      hit = page && fromCommons(page);
      break;
    }
    case "nasa": {
      const r = await getJson<{ collection: { items: NasaItem[] } }>(api.fetch, `https://images-api.nasa.gov/search?nasa_id=${encodeURIComponent(id)}`, "NASA");
      hit = r.collection.items[0] && fromNasa(r.collection.items[0]);
      if (hit) {
        const [file, ...smaller] = await nasaFiles(api, hit.file, hit.kind);
        Object.assign(hit, { file, smaller });
      }
      break;
    }
    default:
      break;
  }
  if (!hit) throw missing();
  return hit;
}

// ----------------------------------------------------------- the finder

export interface PullRequest {
  /** A candidate ref ("pexels:123", "youtube:ID") or any https link. */
  ref: string;
  startSec?: number;
  durationSec?: number;
  /** Automatic picks: start past the opening seconds, which are often a title slate, logo or fade-in. */
  skipIntro?: { knownDurationSec: number | null };
}

/** Where to start when skipping an intro: a third of the way in, at most 20 seconds. */
const pastIntro = (total: number, want: number) => (total - want > 3 ? Math.min(20, Math.floor((total - want) / 3)) : 0);

export interface LookResult {
  /** JPEG contact sheet. */
  image: Buffer;
  frames: { index: number; atSec: number }[];
  durationSec: number | null;
  title?: string;
}

const STOP = new Set("a an and at by for from in into of on or the to with shot video footage clip b-roll broll cinematic slow motion".split(" "));
const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 && !STOP.has(w));

/** Keyword sources return loose matches; auto-fill only accepts ones whose title is about the query. */
function onTopic(c: ClipCandidate, query: string): boolean {
  const q = words(query);
  if (!q.length) return true;
  const t = words(c.title);
  const hits = q.filter((w) => t.some((x) => x.startsWith(w.slice(0, Math.max(4, w.length - 2))) || w.startsWith(x)));
  return hits.length >= Math.ceil(q.length / 2);
}

export class ClipFinder {
  private readonly api: Api;

  constructor(
    private readonly media: MediaStore,
    opts: { fetch?: typeof fetch; env?: NodeJS.ProcessEnv } = {},
  ) {
    this.api = { fetch: opts.fetch ?? ((input, init) => fetch(input, init)), env: opts.env ?? process.env };
  }

  status() {
    return clipSourceStatus(this.api.env);
  }

  /** Searches the sources in parallel; one failing never hides the others. */
  async find(input: FindRequest, trusted: boolean): Promise<FindResult> {
    const query = input.query.replace(/\s+/g, " ").trim();
    if (!query) throw new ClipError("query is empty.", "INVALID_INPUT");
    const req = { ...input, query, kind: input.kind ?? ("video" as const), rights: input.rights ?? ("any" as const), limit: input.limit ?? 12 };
    const status = this.status();
    const wanted = input.sources?.length ? input.sources : CLIP_SOURCES;
    const skipped: FindResult["skipped"] = [];
    const lists = await Promise.all(
      wanted.map(async (source) => {
        const s = status.find((x) => x.source === source)!;
        if (!s.ready) {
          skipped.push({ source, reason: `needs ${s.needs}` });
          return [];
        }
        try {
          return (await search(source, req, this.api, trusted)).filter((c) => req.rights === "any" || c.rights !== "check");
        } catch (err) {
          skipped.push({ source, reason: err instanceof Error ? err.message : String(err) });
          return [];
        }
      }),
    );
    // Interleave so every source is represented near the top.
    const clips: ClipCandidate[] = [];
    for (let i = 0; clips.length < req.limit && lists.some((l) => i < l.length); i++) {
      for (const l of lists) if (l[i] && clips.length < req.limit) clips.push(publicCandidate(l[i]));
    }
    return { query, clips, skipped };
  }

  /** The best n matches for a moment, trying simpler words when the first search finds nothing. */
  async options(
    queries: string[],
    need: { durationSec: number; orientation: Orientation },
    opts: Omit<FindRequest, "query" | "limit"> & { exclude: Set<string> },
    n: number,
    trusted: boolean,
  ): Promise<{ query: string | null; clips: ClipCandidate[] }> {
    const { exclude, ...filter } = opts;
    const tried = new Set<string>();
    for (const q of queries.flatMap((q) => [q, words(q).slice(0, 2).join(" ")])) {
      const query = q.trim();
      if (!query || tried.has(query.toLowerCase())) continue;
      tried.add(query.toLowerCase());
      const { clips } = await this.find({ ...filter, query, orientation: need.orientation, limit: 30 }, trusted);
      const ranked = clips
        .filter((c) => !exclude.has(c.ref))
        .filter((c) => c.source === "pexels" || c.source === "pixabay" || c.source === "giphy" || onTopic(c, query))
        .map((c, i) => {
          let score = -i * 0.3;
          const o = orientationOf(c);
          if (o === need.orientation) score += 3;
          if (c.width && c.height) score += Math.min(c.width, c.height) >= 700 ? 2 : -2;
          if (c.durationSec !== null) score += c.durationSec >= need.durationSec ? 1 : -1;
          if (c.source === "pexels" || c.source === "pixabay") score += 2;
          if (c.rights !== "check") score += 1;
          return { c, score };
        })
        .sort((x, y) => y.score - x.score);
      if (ranked.length) return { query, clips: ranked.slice(0, n).map((r) => r.c) };
    }
    return { query: null, clips: [] };
  }

  private parse(ref: string): { source: ClipSource; id: string } | { url: string } {
    const value = ref.trim();
    const m = /^([a-z]+):(?!\/\/)(.+)$/.exec(value);
    if (m) {
      if (!(CLIP_SOURCES as readonly string[]).includes(m[1])) throw new ClipError(`Unknown clip source "${m[1]}". Sources: ${CLIP_SOURCES.join(", ")}, or an https link.`, "INVALID_INPUT");
      if (m[1] === "youtube") {
        if (!/^[\w-]{11}$/.test(m[2])) throw new ClipError(`Not a YouTube video id: ${m[2]}`, "INVALID_INPUT");
        return { url: `https://www.youtube.com/watch?v=${m[2]}` };
      }
      return { source: m[1] as ClipSource, id: m[2] };
    }
    if (!/^https:\/\//i.test(value)) throw new ClipError("Give a clip ref from find_clips (like pexels:123) or an https link.", "INVALID_INPUT");
    return { url: value };
  }

  /** Web pages go through yt-dlp. A shared server only does that for YouTube. */
  private async checkPage(url: string, trusted: boolean) {
    const host = new URL(url).hostname.toLowerCase();
    if (!trusted && !/^((www|m|music)\.)?youtube\.com$|^youtu\.be$/.test(host)) {
      throw new ClipError("This server only pulls web pages from YouTube. Give a direct media file link, or run Video Architect on your own computer.", "INVALID_INPUT");
    }
    if (trusted) await assertPublicHost(url);
  }

  /** Downloads (a section of) a clip into the media library, with its credit. */
  async pull(input: PullRequest, trusted: boolean): Promise<MediaRecord> {
    const want = input.durationSec;
    const known = input.skipIntro?.knownDurationSec;
    let start = Math.max(0, input.startSec ?? (known ? pastIntro(known, want ?? 15) : 0));
    if (want !== undefined && !(want > 0 && want <= 600)) throw new ClipError("durationSec must be between 0 and 600.", "INVALID_INPUT");
    const target = this.parse(input.ref);
    const measure = Boolean(input.skipIntro) && !known && input.startSec === undefined;
    const key = `${input.ref.trim()}#${measure ? "auto" : start}+${want ?? ""}`;
    const cached = this.media.list().find((r) => r.sourceKey === key);
    if (cached) return cached;

    let credit: MediaCredit;
    let file: string;
    let cleanup: string;
    let title: string;
    let trimmed = false;
    if ("url" in target && !MEDIA_EXTENSIONS.includes(path.extname(new URL(target.url).pathname).toLowerCase())) {
      await this.checkPage(target.url, trusted);
      const section = want ?? 15; // never a whole film by accident
      const got = await pullWebVideo(target.url, { startSec: start, durationSec: section, trusted });
      const i = got.info;
      const cc = /creative commons/i.test(i.license ?? "");
      title = i.title ?? "Web clip";
      credit = {
        title,
        author: i.channel ?? i.uploader ?? null,
        source: i.extractor_key ?? new URL(target.url).hostname,
        page: i.webpage_url ?? target.url,
        license: i.license || (/youtube/i.test(i.extractor_key ?? "") ? "Standard YouTube License: the uploader keeps the rights" : "Unknown"),
        rights: cc ? "credit" : "check",
      };
      file = got.path;
      cleanup = got.dir;
      trimmed = true;
    } else {
      const c = "url" in target ? null : await lookup(target.source, target.id, this.api);
      const url = c?.file ?? (target as { url: string }).url;
      title = c?.title ?? path.basename(decodeURIComponent(new URL(url).pathname));
      credit = c
        ? { title: c.title, author: c.author, source: c.source, page: c.page, license: c.license, licenseUrl: c.licenseUrl, rights: c.rights }
        : { title, author: null, source: new URL(url).hostname, page: url, license: "Unknown", rights: "check" };
      const dl = await downloadFitting([url, ...(c?.smaller ?? [])]);
      file = dl.path;
      cleanup = path.dirname(dl.path);
    }
    try {
      const probe = findFfmpeg() ? await probeMedia(file) : null;
      const length = probe?.durationSec ?? null;
      if (probe && !probe.hasVideo) throw new ClipError("That link has no picture in it.", "PULL_FAILED");
      if (probe && !probe.isImage && !trimmed && length !== null) {
        if (measure) start = await pastStill(file, pastIntro(length, want ?? 15), length, want ?? 15);
        if (start > 0 && start >= length - 0.2) throw new ClipError(`startSec ${start} is past the end of the clip (${length.toFixed(1)}s).`, "INVALID_INPUT");
        const take = want ?? (length - start > 60 ? 15 : undefined);
        if (start > 0 || (take !== undefined && length - start > take + 0.1)) file = await cut(file, cleanup, start, take);
      }
      const ext = path.extname(file) || ".mp4";
      return await this.media.importFile(file, `${title.replace(/[^\w -]+/g, " ").trim().slice(0, 60) || "clip"}${ext}`, "clip", credit.page, { credit, sourceKey: key });
    } catch (err) {
      if (err instanceof FfmpegError) throw new ClipError(`Could not read the clip: ${err.message.slice(0, 300)}`, "PULL_FAILED");
      throw err;
    } finally {
      fs.rmSync(cleanup, { recursive: true, force: true });
    }
  }

  /** Contact sheet of a library item, a candidate, or any link (web pages load a small preview copy). */
  async look(input: { ref: string; startSec?: number; durationSec?: number; frames?: number }, trusted: boolean, localPath?: string): Promise<LookResult> {
    if (!findFfmpeg()) throw new ClipError("Looking at clips needs ffmpeg.", "CLIP_SOURCE_UNAVAILABLE");
    const count = Math.max(1, Math.min(24, Math.round(input.frames ?? 9)));
    let file = localPath;
    let title: string | undefined;
    let cleanup: string | undefined;
    if (!file && isMediaId(input.ref)) {
      file = this.media.filePath(input.ref);
      if (!file) throw new ClipError(`Media ${input.ref} not found.`, "NOT_FOUND");
      title = this.media.get(input.ref)?.name;
    }
    try {
      if (!file) {
        const target = this.parse(input.ref);
        const cacheDir = path.join(this.media.dir, "previews");
        const hash = crypto.createHash("sha256").update("url" in target ? target.url : input.ref.trim()).digest("hex").slice(0, 24);
        const hit = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).find((f) => f.startsWith(hash)) : undefined;
        if (hit) file = path.join(cacheDir, hit);
        else {
          let got: string;
          if ("url" in target && !MEDIA_EXTENSIONS.includes(path.extname(new URL(target.url).pathname).toLowerCase())) {
            await this.checkPage(target.url, trusted);
            const v = await pullWebVideo(target.url, { proxy: true, trusted });
            title = v.info.title;
            cleanup = v.dir;
            got = v.path;
          } else {
            const c = "url" in target ? null : await lookup(target.source, target.id, this.api);
            title = c?.title;
            // The smallest version is plenty for a preview.
            const dl = await downloadFitting(c ? [...(c.smaller ?? []).filter((f) => !/~orig\./.test(f)).reverse(), c.file] : [(target as { url: string }).url]);
            cleanup = path.dirname(dl.path);
            got = dl.path;
          }
          fs.mkdirSync(cacheDir, { recursive: true });
          prune(cacheDir, 30);
          file = path.join(cacheDir, hash + (path.extname(got) || ".mp4"));
          fs.copyFileSync(got, file);
        }
      }
      return { ...(await contactSheet(file, { startSec: input.startSec, durationSec: input.durationSec, frames: count })), title };
    } finally {
      if (cleanup) fs.rmSync(cleanup, { recursive: true, force: true });
    }
  }

  /** One picture of all candidates' thumbnails, numbered in order, for choosing at a glance. */
  async thumbnails(clips: ClipCandidate[]): Promise<Buffer | null> {
    if (!findFfmpeg() || !clips.length) return null;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "va-thumbs-"));
    try {
      const shown = clips.slice(0, 24);
      await Promise.all(
        shown.map(async (c, i) => {
          let input: string[] = ["-f", "lavfi", "-i", "color=c=0x1f2937:s=320x180"];
          if (c.thumbnail) {
            try {
              const dl = await downloadVideo(c.thumbnail, 10 * 1024 * 1024);
              const f = path.join(dir, `raw${i}${path.extname(dl.path)}`);
              fs.renameSync(dl.path, f);
              fs.rmSync(path.dirname(dl.path), { recursive: true, force: true });
              input = ["-i", f];
            } catch {
              // keep the blank tile
            }
          }
          const tile = async (inp: string[]) => runFfmpeg([...inp, "-frames:v", "1", "-vf", tileFilter(String(i + 1), dir), path.join(dir, `t${String(i).padStart(3, "0")}.png`)], { cwd: dir });
          await tile(input).catch(() => tile(["-f", "lavfi", "-i", "color=c=0x1f2937:s=320x180"]));
        }),
      );
      return await tileUp(dir, shown.length);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

function publicCandidate(c: ClipCandidate & { file?: string }): ClipCandidate {
  const { file: _file, ...rest } = c;
  return rest;
}

/** Downloads the first version that is within the size limit. */
async function downloadFitting(urls: string[]) {
  for (const [i, url] of urls.entries()) {
    try {
      return await downloadVideo(url);
    } catch (err) {
      if (i === urls.length - 1 || !/larger than|exceeded/.test(String(err))) throw err;
    }
  }
  throw new ClipError("No file to download.", "NOT_FOUND");
}

/** Keeps a preview cache to its newest `keep` files. */
function prune(dir: string, keep: number) {
  const files = fs.readdirSync(dir).map((f) => ({ f: path.join(dir, f), t: fs.statSync(path.join(dir, f)).mtimeMs }));
  for (const { f } of files.sort((a, b) => b.t - a.t).slice(keep)) fs.rmSync(f, { force: true });
}

/** If the picture stands still at `start` (a title slate), moves on to where it starts moving. */
async function pastStill(file: string, start: number, total: number, want: number): Promise<number> {
  const log = await runFfmpeg(["-t", "40", "-i", file, "-an", "-vf", "fps=8,scale=160:-2,freezedetect=n=0.003:d=1", "-f", "null", "-"]).catch(() => "");
  const from = [...log.matchAll(/freeze_start: ([\d.]+)/g)].map((m) => Number(m[1]));
  const to = [...log.matchAll(/freeze_end: ([\d.]+)/g)].map((m) => Number(m[1]));
  const i = from.findIndex((f, n) => f <= start + 0.5 && (to[n] ?? 0) > start);
  if (i < 0) return start;
  const moving = Math.round((to[i] + 0.3) * 10) / 10;
  return total - moving >= Math.min(want, 2) ? moving : start;
}

async function cut(file: string, dir: string, start: number, take: number | undefined): Promise<string> {
  const out = path.join(dir, "cut.mp4");
  const codec = findFfmpeg()?.h264 ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18"] : ["-c:v", "mpeg4", "-q:v", "2"];
  await runFfmpeg(["-ss", String(start), ...(take ? ["-t", String(take)] : []), "-i", file, "-map", "0:v:0", "-map", "0:a:0?", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p", ...codec, "-c:a", "aac", "-movflags", "+faststart", out]);
  return out;
}

// ------------------------------------------------------- contact sheets

/** Fits a frame in a tile with a label in the corner. */
function tileFilter(label: string, dir: string, w = 320, h = 180): string {
  const base = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=rgb24`;
  const font = findFont();
  if (!font || !findFfmpeg()?.drawtext) return base;
  const copy = path.join(dir, "font.otf");
  if (!fs.existsSync(copy)) fs.copyFileSync(font, copy);
  return `${base},drawtext=fontfile=font.otf:text='${label.replace(/[^\w.]/g, "")}':x=6:y=6:fontsize=20:fontcolor=yellow:box=1:boxcolor=black@0.75:boxborderw=5`;
}

async function tileUp(dir: string, count: number, tall = false): Promise<Buffer> {
  const cols = Math.min(count, tall ? (count <= 10 ? 5 : 8) : count <= 4 ? 2 : count <= 9 ? 3 : 4);
  const rows = Math.ceil(count / cols);
  await runFfmpeg(["-framerate", "1", "-i", path.join(dir, "t%03d.png"), "-vf", `tile=${cols}x${rows}:padding=4:color=black`, "-frames:v", "1", "-q:v", "4", path.join(dir, "sheet.jpg")]);
  return fs.readFileSync(path.join(dir, "sheet.jpg"));
}

/** Evenly spaced frames, labelled with their time in seconds, tiled into one JPEG. */
export async function contactSheet(file: string, opts: { startSec?: number; durationSec?: number; frames: number }): Promise<Omit<LookResult, "title">> {
  const probe = await probeMedia(file);
  if (!probe.hasVideo) throw new ClipError("There is no picture to look at in that file.", "INVALID_INPUT");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "va-look-"));
  try {
    const total = probe.isImage ? 0 : probe.durationSec ?? 0;
    const start = Math.min(Math.max(0, opts.startSec ?? 0), Math.max(0, total - 0.1));
    const span = Math.min(opts.durationSec ?? total, total - start);
    const count = probe.isImage || span <= 0 ? 1 : opts.frames;
    const tall = Boolean(probe.width && probe.height && probe.height > probe.width * 1.1);
    const [w, h] = tall ? [216, 384] : [384, 216];
    const frames = Array.from({ length: count }, (_, index) => ({ index, atSec: Math.round((start + (span * (index + 0.5)) / count) * 100) / 100 }));
    for (const f of frames) {
      const seek = probe.isImage ? [] : ["-ss", String(f.atSec)];
      const out = path.join(dir, `t${String(f.index).padStart(3, "0")}.png`);
      await runFfmpeg([...seek, "-i", path.resolve(file), "-frames:v", "1", "-vf", tileFilter(probe.isImage ? "still" : `${f.atSec.toFixed(1)}s`, dir, w, h), out], { cwd: dir });
      // Seeking past the last frame writes nothing; use a blank tile so the grid stays aligned.
      if (!fs.existsSync(out)) await runFfmpeg(["-f", "lavfi", "-i", `color=c=black:s=${w}x${h}`, "-frames:v", "1", out]);
    }
    return { image: await tileUp(dir, frames.length, tall), frames, durationSec: probe.isImage ? null : probe.durationSec };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
