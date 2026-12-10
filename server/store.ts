import fs from "node:fs";
import path from "node:path";
import { VideoBlueprintSchema, type VideoBlueprint } from "../src/core";

const ID_PATTERN = /^bp_[A-Za-z0-9]{6,40}$/;

export interface BlueprintSummary {
  id: string;
  title: string;
  revision: number;
  segments: number;
  totalDurationSec: number;
  source: VideoBlueprint["source"];
  updatedAt: string;
}

/**
 * Small blueprint store: in-memory LRU with optional JSON-file persistence
 * (one file per blueprint). Good enough for a single instance; swap for a DB
 * when running multiple replicas.
 */
export class BlueprintStore {
  private readonly cache = new Map<string, VideoBlueprint>();

  constructor(
    private readonly dir: string | null,
    private readonly maxItems = 500,
  ) {
    if (dir) {
      fs.mkdirSync(dir, { recursive: true });
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith(".json")) continue;
        try {
          const bp = VideoBlueprintSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")));
          this.cache.set(bp.id, bp);
        } catch {
          // Ignore corrupt/legacy files.
        }
      }
    }
  }

  static isValidId(id: string): boolean {
    return ID_PATTERN.test(id);
  }

  get(id: string): VideoBlueprint | undefined {
    if (!BlueprintStore.isValidId(id)) return undefined;
    return this.cache.get(id);
  }

  save(bp: VideoBlueprint): VideoBlueprint {
    if (!BlueprintStore.isValidId(bp.id)) throw new Error(`Invalid blueprint id: ${bp.id}`);
    this.cache.delete(bp.id);
    this.cache.set(bp.id, bp);
    if (this.dir) {
      const tmp = path.join(this.dir, `${bp.id}.json.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(bp));
      fs.renameSync(tmp, path.join(this.dir, `${bp.id}.json`));
    }
    this.evict();
    return bp;
  }

  delete(id: string): boolean {
    if (!BlueprintStore.isValidId(id)) return false;
    const existed = this.cache.delete(id);
    if (this.dir) fs.rmSync(path.join(this.dir, `${id}.json`), { force: true });
    return existed;
  }

  list(limit = 50): BlueprintSummary[] {
    return [...this.cache.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map((bp) => ({
        id: bp.id,
        title: bp.title,
        revision: bp.revision,
        segments: bp.segments.length,
        totalDurationSec: bp.totalDurationSec,
        source: bp.source,
        updatedAt: bp.updatedAt,
      }));
  }

  private evict() {
    while (this.cache.size > this.maxItems) {
      const oldest = [...this.cache.values()].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))[0];
      this.delete(oldest.id);
    }
  }
}
