/**
 * Script or transcript in, B-roll out. No rendering involved, so it slots into
 * an edit that already exists: each moment says when to place the clip, and the
 * files land in a folder with broll.json and credits.md.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { SettingsPatchSchema, extractKeywords, groupCues, parseTranscript, type SegmentOperation } from "../src/core";
import { CLIP_SOURCES, ClipError, type ClipCandidate, type Orientation } from "./clips";
import { pool } from "./generators";
import type { JobUpdate } from "./jobs";
import { creditsMarkdown } from "./kit";
import type { MediaCredit } from "./media";
import { outputSize } from "./render";
import type { ArchitectService } from "./service";
import { ServiceError } from "./service";

export const BrollRequestSchema = z.object({
  text: z
    .string()
    .max(500_000)
    .optional()
    .describe("A script, or a transcript with times: SRT, VTT, or lines like '[00:12] ...'. Timed transcripts keep their times, so clips can be laid over an existing edit."),
  moments: z
    .array(
      z.object({
        text: z.string().max(2000).default("").describe("What is said, or what the moment is about."),
        query: z.string().max(200).optional().describe("What to search for: 2-4 concrete, filmable words ('crowded subway platform'), not the abstract idea."),
        startSec: z.number().nonnegative().optional().describe("When the clip goes in, in the existing edit."),
        endSec: z.number().positive().optional(),
      }),
    )
    .min(1)
    .max(200)
    .optional()
    .describe("Best results: choose the moments and search words yourself instead of passing text."),
  title: z.string().max(200).optional(),
  settings: SettingsPatchSchema.optional().describe("platform or aspectRatio decides whether to look for vertical or wide clips."),
  mode: z.enum(["options", "pull"]).default("options").describe("options = list matching clips per moment to choose from. pull = download the best match for each."),
  optionsPerMoment: z.number().int().min(1).max(10).default(3),
  maxMoments: z.number().int().min(1).max(200).default(30).describe("Long transcripts: how many moments get B-roll, spread evenly."),
  sources: z.array(z.enum(CLIP_SOURCES)).optional(),
  rights: z
    .enum(["any", "reusable"])
    .optional()
    .describe("reusable = stock, public domain and Creative Commons. any = also other people's YouTube videos and Giphy clips. Default: any for options, reusable for pull."),
  outputDir: z.string().max(1000).optional().describe("Local only, with pull: folder for the clip files, broll.json and credits.md."),
});
export type BrollRequest = z.input<typeof BrollRequestSchema>;

export interface BrollMoment {
  segmentId: string;
  startSec: number;
  endSec: number;
  text: string;
  query: string;
  options?: Pick<ClipCandidate, "ref" | "title" | "source" | "durationSec" | "rights" | "page">[];
  clip?: { mediaId: string; file?: string; title: string; ref: string; durationSec: number | null; credit?: MediaCredit };
  note?: string;
}

export interface BrollResult {
  /** The same moments as a blueprint, ready for render_video or make_edit_kit. */
  blueprintId: string;
  /** true when the times came from the user's transcript or moments. */
  timed: boolean;
  moments: BrollMoment[];
  skippedMoments: number;
  dir?: string;
  sourcesNotReady: { source: string; needs?: string }[];
  warnings: string[];
}

interface Moment {
  text: string;
  startSec?: number;
  endSec?: number;
  queries: string[];
}

function spread<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  return Array.from({ length: max }, (_, i) => items[Math.floor((i * items.length) / max)]);
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "clip";

export async function brollPipeline(service: ArchitectService, input: BrollRequest, ctx: { allowLocalFiles: boolean; update?: JobUpdate }): Promise<BrollResult> {
  const req = BrollRequestSchema.parse(input);
  if (Boolean(req.text?.trim()) === Boolean(req.moments)) throw new ServiceError("Give either text (a script or transcript) or moments.", 400, "INVALID_INPUT");
  if (req.outputDir && !ctx.allowLocalFiles) throw new ServiceError("outputDir is only available from the CLI or stdio MCP server.", 400, "LOCAL_FILES_DISABLED");
  if (req.outputDir && req.mode !== "pull") throw new ServiceError("outputDir needs mode=pull.", 400, "INVALID_INPUT");
  const update = ctx.update ?? (() => {});
  const warnings: string[] = [];

  // ---- which moments
  update({ stage: "plan", progress: 0.02, message: "Reading the text" });
  let all: Moment[];
  const cues = req.text ? parseTranscript(req.text) : null;
  if (req.moments) {
    all = req.moments.map((m) => {
      if (m.endSec !== undefined && m.endSec <= (m.startSec ?? 0)) throw new ServiceError(`Moment "${(m.query ?? m.text).slice(0, 40)}" ends before it starts.`, 400, "INVALID_INPUT");
      const words = extractKeywords(m.text, 3).join(" ");
      const queries = [m.query, words].filter((q): q is string => Boolean(q?.trim()));
      if (!queries.length) throw new ServiceError("Each moment needs text or a query.", 400, "INVALID_INPUT");
      return { text: m.text || m.query!, startSec: m.startSec, endSec: m.endSec, queries };
    });
  } else if (cues) {
    if (!cues.length) throw new ServiceError("The transcript has times but no words.", 400, "INVALID_INPUT");
    all = groupCues(cues).map((c) => {
      const k = extractKeywords(c.text, 4);
      return { text: c.text, startSec: c.startSec, endSec: c.endSec, queries: [k.slice(0, 3).join(" "), k.slice(0, 2).join(" "), k[0] ?? ""].filter(Boolean) };
    });
  } else {
    const bp = await service.analyzeScript({ script: req.text!, settings: req.settings, title: req.title, save: false });
    all = bp.segments.map((s) => ({ text: s.segment, startSec: s.startSec, endSec: s.endSec, queries: [...s.stockQuery, s.primarySubject].filter(Boolean) }));
  }
  const searchable = all.filter((m) => m.queries.length);
  const moments = spread(searchable, req.maxMoments);
  const skippedMoments = all.length - moments.length;
  if (!moments.length) throw new ServiceError("Nothing to search for in that text.", 400, "INVALID_INPUT");

  // Moments without times run back to back.
  let cursor = 0;
  const placed = moments.map((m) => {
    const startSec = m.startSec ?? cursor;
    const endSec = m.endSec ?? startSec + 3;
    cursor = endSec;
    return { ...m, startSec, endSec };
  });
  const timed = Boolean(cues) || Boolean(req.moments?.some((m) => m.startSec !== undefined));
  let bp = service.createFromDraft({
    draft: {
      title: req.title || (placed[0].text.split(/\s+/).slice(0, 8).join(" ") || "B-roll").slice(0, 200),
      segments: placed.map((m) => ({ segment: m.text, stockQuery: m.queries, durationSec: Math.min(60, Math.max(0.5, m.endSec - m.startSec)) })),
    },
    settings: req.settings,
  });

  // ---- search (and pull)
  const { width, height } = outputSize(bp.settings.aspectRatio, "standard");
  const orientation: Orientation = width > height * 1.1 ? "landscape" : height > width * 1.1 ? "portrait" : "square";
  const status = service.clips.status();
  const asked = status.filter((s) => !req.sources || req.sources.includes(s.source));
  const sources = asked.filter((s) => s.ready).map((s) => s.source);
  const notReady = asked.filter((s) => !s.ready).map((s) => ({ source: s.source, needs: s.needs }));
  if (!sources.length) throw new ServiceError(`No clip source is set up: ${notReady.map((s) => `${s.source} needs ${s.needs}`).join("; ")}.`, 503, "CLIP_SOURCE_UNAVAILABLE");
  const rights = req.rights ?? (req.mode === "pull" ? "reusable" : "any");
  const dir = req.outputDir ? path.resolve(req.outputDir) : undefined;
  if (dir) fs.mkdirSync(dir, { recursive: true });

  const taken = new Set<string>();
  let done = 0;
  const results = await pool(placed, 3, async (m, i): Promise<BrollMoment> => {
    const seg = bp.segments[i];
    const base: BrollMoment = { segmentId: seg.id, startSec: round(m.startSec), endSec: round(m.endSec), text: m.text, query: m.queries[0] };
    const need = { durationSec: Math.min(15, m.endSec - m.startSec), orientation };
    try {
      if (req.mode === "options") {
        const found = await service.clips.options(m.queries, need, { sources, rights, exclude: new Set() }, req.optionsPerMoment, ctx.allowLocalFiles);
        return {
          ...base,
          query: found.query ?? base.query,
          options: found.clips.map(({ ref, title, source, durationSec, rights: r, page }) => ({ ref, title, source, durationSec, rights: r, page })),
          ...(found.clips.length ? {} : { note: "Nothing found. Try find_clips with other words." }),
        };
      }
      let why = "nothing suitable was found";
      for (let attempt = 0; attempt < 3; attempt++) {
        const found = await service.clips.options(m.queries, need, { sources, rights, exclude: taken }, 1, ctx.allowLocalFiles);
        const c = found.clips[0];
        if (!c) break;
        if (taken.has(c.ref)) continue;
        taken.add(c.ref);
        try {
          const spare = (c.durationSec ?? 0) - need.durationSec;
          const rec = await service.clips.pull({ ref: c.ref, startSec: spare > 3 ? Math.min(20, Math.floor(spare / 3)) : 0, durationSec: Math.ceil(need.durationSec + 1) }, ctx.allowLocalFiles);
          const file = dir ? service.media.copyTo(rec.id, dir, `${String(i + 1).padStart(3, "0")}-${slug(found.query ?? base.query)}`) : undefined;
          return { ...base, query: found.query ?? base.query, clip: { mediaId: rec.id, ...(file ? { file } : {}), title: c.title, ref: c.ref, durationSec: rec.durationSec, credit: rec.credit } };
        } catch (err) {
          why = err instanceof Error ? err.message : String(err);
        }
      }
      return { ...base, note: `No clip: ${why}.` };
    } catch (err) {
      return { ...base, note: err instanceof ClipError || err instanceof Error ? err.message : String(err) };
    } finally {
      done++;
      update({ stage: "clips", progress: 0.05 + (done / placed.length) * 0.95, message: `${req.mode === "pull" ? "Pulling" : "Finding"} clips ${done}/${placed.length}` });
    }
  });

  const ops = results.flatMap((r) => (r.clip ? [{ op: "update", segmentId: r.segmentId, patch: { media: r.clip.mediaId } } as SegmentOperation] : []));
  if (ops.length) bp = service.editSegments(bp.id, ops);
  if (results.some((r) => r.clip?.credit?.rights === "check")) warnings.push("Some clips belong to someone else. Check you may use them before publishing.");
  if (skippedMoments) warnings.push(`${skippedMoments} moment(s) got no search. Raise maxMoments, or pass the moments you want.`);
  const out: BrollResult = { blueprintId: bp.id, timed, moments: results, skippedMoments, ...(dir ? { dir } : {}), sourcesNotReady: notReady, warnings };
  if (dir) {
    fs.writeFileSync(
      path.join(dir, "broll.json"),
      JSON.stringify({ title: bp.title, timed, aspectRatio: bp.settings.aspectRatio, clips: results.map((r) => ({ ...r, clip: r.clip ? { ...r.clip, file: r.clip.file && path.basename(r.clip.file) } : null })) }, null, 2) + "\n",
    );
    fs.writeFileSync(path.join(dir, "credits.md"), creditsMarkdown(bp.title, results.flatMap((r) => (r.clip?.credit ? [{ shot: r.clip.file ? path.basename(r.clip.file) : r.segmentId, credit: r.clip.credit }] : []))));
  }
  return out;
}

const round = (n: number) => Math.round(n * 100) / 100;
