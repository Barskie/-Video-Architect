/**
 * Media library: footage, B-roll clips, images, music and voiceovers that
 * the renderer can use. Files live in one directory with a JSON index.
 *
 * A "media ref" is how blueprints point at media:
 *   - "med_xxx"          an item in this library (uploads, downloads, generated clips)
 *   - "/abs/or/rel/path" a local file — only where local files are allowed (CLI, stdio MCP)
 *   - "https://..."      downloaded on first use (SSRF-guarded) and cached in the library
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { findFfmpeg, probeMedia } from "./ffmpeg";
import { VideoInputError, downloadVideo } from "./video";

export type MediaKind = "video" | "image" | "audio" | "other";

/** Where a pulled clip came from and on what terms. */
export interface MediaCredit {
  title: string;
  author: string | null;
  source: string;
  page: string;
  license: string;
  licenseUrl?: string;
  /** free = use freely; credit = reuse allowed with credit; check = someone else's work, the user decides. */
  rights: "free" | "credit" | "check";
}

export interface MediaRecord {
  id: string;
  name: string;
  kind: MediaKind;
  mimeType: string;
  bytes: number;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  origin: "upload" | "file" | "url" | "generated" | "clip";
  /** Where it came from (URL, or prompt for generated clips). */
  sourceUrl?: string;
  /** Pulled clips: attribution. */
  credit?: MediaCredit;
  /** Pulled clips: which ref and section this is, so the same pull isn't repeated. */
  sourceKey?: string;
  createdAt: string;
}

interface StoredRecord extends MediaRecord {
  /** Absolute path on disk (inside the library, or the user's own file for origin=file). */
  path: string;
}

const ID = /^med_[A-Za-z0-9_-]{8,40}$/;

const EXT_KIND: Record<string, [MediaKind, string]> = {
  ".mp4": ["video", "video/mp4"],
  ".m4v": ["video", "video/mp4"],
  ".mov": ["video", "video/quicktime"],
  ".webm": ["video", "video/webm"],
  ".mkv": ["video", "video/x-matroska"],
  ".avi": ["video", "video/x-msvideo"],
  ".png": ["image", "image/png"],
  ".jpg": ["image", "image/jpeg"],
  ".jpeg": ["image", "image/jpeg"],
  ".webp": ["image", "image/webp"],
  ".gif": ["image", "image/gif"],
  ".mp3": ["audio", "audio/mpeg"],
  ".wav": ["audio", "audio/wav"],
  ".m4a": ["audio", "audio/mp4"],
  ".aac": ["audio", "audio/aac"],
  ".ogg": ["audio", "audio/ogg"],
  ".flac": ["audio", "audio/flac"],
};

const MIME_EXT: Record<string, string> = Object.fromEntries(Object.entries(EXT_KIND).map(([ext, [, mime]]) => [mime, ext]));

export const MEDIA_EXTENSIONS = Object.keys(EXT_KIND);

export function kindFromName(name: string): { kind: MediaKind; mimeType: string } {
  const hit = EXT_KIND[path.extname(name.split("?")[0]).toLowerCase()];
  return hit ? { kind: hit[0], mimeType: hit[1] } : { kind: "other", mimeType: "application/octet-stream" };
}

export class MediaError extends Error {
  constructor(
    message: string,
    readonly code: "NOT_FOUND" | "INVALID_MEDIA" | "LOCAL_FILES_DISABLED",
  ) {
    super(message);
    this.name = "MediaError";
  }
}

export function isMediaId(ref: string): boolean {
  return ID.test(ref);
}

export class MediaStore {
  private readonly records = new Map<string, StoredRecord>();
  private readonly indexFile: string;

  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.indexFile = path.join(dir, "index.json");
    try {
      const raw = JSON.parse(fs.readFileSync(this.indexFile, "utf8")) as StoredRecord[];
      for (const r of raw) if (ID.test(r.id) && fs.existsSync(r.path)) this.records.set(r.id, r);
    } catch {
      // fresh library
    }
  }

  private persist() {
    const tmp = this.indexFile + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify([...this.records.values()], null, 1));
    fs.renameSync(tmp, this.indexFile);
  }

  private newId() {
    return "med_" + crypto.randomBytes(12).toString("base64url");
  }

  private async describe(file: string, name: string, mimeHint?: string) {
    let { kind, mimeType } = kindFromName(name);
    if (kind === "other" && mimeHint) {
      const base = mimeHint.split(";")[0].trim();
      if (base.startsWith("video/")) kind = "video";
      else if (base.startsWith("image/")) kind = "image";
      else if (base.startsWith("audio/")) kind = "audio";
      mimeType = base;
    }
    let durationSec: number | null = null;
    let width: number | null = null;
    let height: number | null = null;
    if (findFfmpeg()) {
      try {
        const p = await probeMedia(file);
        durationSec = p.isImage ? null : p.durationSec;
        width = p.width;
        height = p.height;
        if (kind === "other") kind = p.isImage ? "image" : p.hasVideo ? "video" : p.hasAudio ? "audio" : "other";
      } catch {
        if (kind === "other") throw new MediaError(`${name} is not a video, image or audio file.`, "INVALID_MEDIA");
      }
    }
    return { kind, mimeType, durationSec: durationSec === null ? null : Math.round(durationSec * 1000) / 1000, width, height };
  }

  private async register(file: string, name: string, origin: MediaRecord["origin"], extra: { mimeType?: string; sourceUrl?: string; id?: string; credit?: MediaCredit; sourceKey?: string } = {}) {
    const info = await this.describe(file, name, extra.mimeType);
    const rec: StoredRecord = {
      id: extra.id ?? this.newId(),
      name,
      ...info,
      bytes: fs.statSync(file).size,
      origin,
      sourceUrl: extra.sourceUrl,
      ...(extra.credit ? { credit: extra.credit } : {}),
      ...(extra.sourceKey ? { sourceKey: extra.sourceKey } : {}),
      createdAt: new Date().toISOString(),
      path: file,
    };
    this.records.set(rec.id, rec);
    this.persist();
    return publicRecord(rec);
  }

  private targetPath(id: string, name: string, mimeType?: string) {
    let ext = path.extname(name).toLowerCase();
    if (!EXT_KIND[ext]) ext = (mimeType && MIME_EXT[mimeType.split(";")[0]]) || ext || ".bin";
    return path.join(this.dir, id + ext.replace(/[^.a-z0-9]/g, ""));
  }

  /** Copies bytes into the library. */
  async addBuffer(name: string, data: Buffer, mimeType?: string, origin: MediaRecord["origin"] = "upload", sourceUrl?: string) {
    if (data.length === 0) throw new MediaError("Media file is empty.", "INVALID_MEDIA");
    const id = this.newId();
    const file = this.targetPath(id, safeName(name), mimeType);
    fs.writeFileSync(file, data);
    return this.register(file, safeName(name), origin, { mimeType, sourceUrl, id }).catch((err) => {
      fs.rmSync(file, { force: true });
      throw err;
    });
  }

  /** Streams an upload into the library (no full buffering), enforcing maxBytes. */
  async addStream(name: string, stream: Readable, maxBytes: number, mimeType?: string) {
    const id = this.newId();
    const file = this.targetPath(id, safeName(name), mimeType);
    let seen = 0;
    stream.on("data", (chunk: Buffer) => {
      seen += chunk.length;
      if (seen > maxBytes) stream.destroy(new MediaError(`Upload exceeds the ${Math.round(maxBytes / 1048576)}MB limit.`, "INVALID_MEDIA"));
    });
    try {
      await pipeline(stream, fs.createWriteStream(file));
      if (seen === 0) throw new MediaError("Uploaded file is empty.", "INVALID_MEDIA");
      return await this.register(file, safeName(name), "upload", { mimeType, id });
    } catch (err) {
      fs.rmSync(file, { force: true });
      throw err;
    }
  }

  /** Registers a local file in place (CLI / stdio only — the caller checks permission). */
  async addLocalFile(filePath: string, opts: { copy?: boolean; name?: string } = {}) {
    const abs = path.resolve(filePath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new MediaError(`File not found: ${filePath}`, "NOT_FOUND");
    const name = opts.name || path.basename(abs);
    const existing = [...this.records.values()].find((r) => r.origin === "file" && r.path === abs && r.bytes === fs.statSync(abs).size);
    if (existing && !opts.copy) return publicRecord(existing);
    if (opts.copy) {
      const id = this.newId();
      const file = this.targetPath(id, name);
      fs.copyFileSync(abs, file);
      return this.register(file, name, "upload", { id });
    }
    return this.register(abs, name, "file");
  }

  /** Moves a file this app produced (e.g. a generated clip) into the library. */
  async importFile(file: string, name: string, origin: MediaRecord["origin"], sourceUrl?: string, extra: { credit?: MediaCredit; sourceKey?: string } = {}) {
    const id = this.newId();
    const target = this.targetPath(id, safeName(name));
    try {
      fs.renameSync(file, target);
    } catch (err) {
      // Temp dirs are often on another filesystem: copy, then remove.
      if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
      fs.copyFileSync(file, target);
      fs.rmSync(file, { force: true });
    }
    return this.register(target, safeName(name), origin, { id, sourceUrl, ...extra });
  }

  /** Downloads an https URL into the library (or returns the cached copy). */
  async addUrl(url: string, maxBytes?: number) {
    const cached = [...this.records.values()].find((r) => r.origin === "url" && r.sourceUrl === url);
    if (cached) return publicRecord(cached);
    if (!/^https:\/\//i.test(url)) throw new MediaError("Media URLs must be https.", "INVALID_MEDIA");
    const dl = await downloadVideo(url, maxBytes);
    const name = safeName(path.basename(new URL(url).pathname) || "download" + path.extname(dl.path));
    const id = this.newId();
    const file = this.targetPath(id, name, dl.mimeType);
    fs.renameSync(dl.path, file);
    fs.rmSync(path.dirname(dl.path), { recursive: true, force: true });
    return this.register(file, name, "url", { sourceUrl: url, id, mimeType: dl.mimeType });
  }

  get(id: string): MediaRecord | undefined {
    const r = this.records.get(id);
    return r ? publicRecord(r) : undefined;
  }

  /** Absolute path of a library item (for streaming it back). */
  filePath(id: string): string | undefined {
    return this.records.get(id)?.path;
  }

  /** Copies an item out of the library as <dir>/<name>.<ext>; returns the new path. */
  copyTo(id: string, dir: string, name: string): string {
    const r = this.records.get(id);
    if (!r) throw new MediaError(`Media ${id} not found.`, "NOT_FOUND");
    const abs = path.resolve(dir);
    fs.mkdirSync(abs, { recursive: true });
    const target = path.join(abs, safeName(name) + path.extname(r.path));
    fs.copyFileSync(r.path, target);
    return target;
  }

  list(kind?: MediaKind): MediaRecord[] {
    return [...this.records.values()]
      .filter((r) => !kind || r.kind === kind)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(publicRecord);
  }

  delete(id: string): boolean {
    const r = this.records.get(id);
    if (!r) return false;
    this.records.delete(id);
    // Never delete the user's own files that were registered in place.
    if (r.origin !== "file" && r.path.startsWith(this.dir)) fs.rmSync(r.path, { force: true });
    this.persist();
    return true;
  }

  /** Turns a media ref into a local file path the renderer can read. */
  async resolve(ref: string, opts: { allowLocalFiles: boolean }): Promise<{ path: string; record?: MediaRecord }> {
    const value = ref.trim();
    if (isMediaId(value)) {
      const r = this.records.get(value);
      if (!r) throw new MediaError(`Media ${value} not found. Upload it first (add_media / POST /api/v1/media).`, "NOT_FOUND");
      return { path: r.path, record: publicRecord(r) };
    }
    if (/^https?:\/\//i.test(value)) {
      try {
        const rec = await this.addUrl(value);
        return { path: this.records.get(rec.id)!.path, record: rec };
      } catch (err) {
        if (err instanceof VideoInputError) throw new MediaError(err.message, "INVALID_MEDIA");
        throw err;
      }
    }
    if (!opts.allowLocalFiles) {
      throw new MediaError(
        `"${value}" looks like a local path. Local files are only readable from the CLI or the stdio MCP server; upload it instead (add_media / POST /api/v1/media) and use its med_ id.`,
        "LOCAL_FILES_DISABLED",
      );
    }
    const abs = path.resolve(value.replace(/^file:\/\//, ""));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new MediaError(`File not found: ${value}`, "NOT_FOUND");
    return { path: abs };
  }
}

function publicRecord(r: StoredRecord): MediaRecord {
  const { path: _path, ...rest } = r;
  return rest;
}

function safeName(name: string): string {
  const base = path.basename(name).replace(/[^\w.\- ()]+/g, "_").slice(0, 120);
  return base || "media";
}
