/**
 * Git "inbox" workflow: a bot (Claude, Grok, a teammate) commits a job file
 * to inbox/, and `npm run va -- inbox` (locally or in GitHub Actions) writes
 * the results to outbox/<job-name>/. Idempotent: unchanged jobs are skipped.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ProductionSettingsSchema, SegmentDraftSchema, VideoTaskSchema } from "../src/core";
import { breakdownToMarkdown, reviewToMarkdown, writeBlueprintBundle } from "./reports";
import type { ArchitectService } from "./service";
import { parseVideoInput } from "./video";

const Settings = ProductionSettingsSchema.partial().optional();

export const InboxJobSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("script"),
    script: z.string().min(1),
    title: z.string().optional(),
    mode: z.enum(["auto", "ai", "heuristic"]).optional(),
    settings: Settings,
  }),
  z.object({
    type: z.literal("segments"),
    title: z.string().min(1),
    overallTone: z.string().optional(),
    script: z.string().optional(),
    segments: z.array(SegmentDraftSchema).min(1),
    settings: Settings,
  }),
  z.object({
    type: z.literal("video"),
    task: VideoTaskSchema.default("plan_edit"),
    videoUrl: z.string().optional(),
    filePath: z.string().optional().describe("Relative to the inbox directory."),
    title: z.string().optional(),
    instructions: z.string().optional(),
    blueprintId: z.string().optional(),
    sampleFps: z.number().min(0.1).max(10).optional(),
    settings: Settings,
  }),
  z.object({ type: z.literal("import"), blueprint: z.record(z.string(), z.unknown()), settings: Settings }),
]);
export type InboxJob = z.infer<typeof InboxJobSchema>;

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|mpe?g)$/i;
const SKIP = /^(README|\.|_)/i;

export interface InboxResult {
  job: string;
  status: "done" | "skipped" | "error";
  outDir: string;
  blueprintId?: string;
  error?: string;
}

function jobFromFile(file: string, inboxDir: string): InboxJob {
  const ext = path.extname(file).toLowerCase();
  const stem = path.basename(file, ext);
  if (ext === ".txt" || ext === ".md") {
    return { type: "script", script: fs.readFileSync(file, "utf8"), title: stem.replace(/[-_]+/g, " ") };
  }
  if (VIDEO_EXT.test(file)) {
    return { type: "video", task: "plan_edit", filePath: path.relative(inboxDir, file), title: stem.replace(/[-_]+/g, " ") };
  }
  return InboxJobSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
}

function hashFile(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export async function runJob(service: ArchitectService, job: InboxJob, outDir: string, baseDir: string) {
  switch (job.type) {
    case "script": {
      const bp = await service.analyzeScript(job);
      writeBlueprintBundle(bp, outDir);
      return { blueprintId: bp.id };
    }
    case "segments": {
      const { settings, script, ...draft } = job;
      const bp = service.createFromDraft({ draft, settings, script });
      writeBlueprintBundle(bp, outDir);
      return { blueprintId: bp.id };
    }
    case "import": {
      const bp = service.importBlueprint(job.blueprint, job.settings);
      writeBlueprintBundle(bp, outDir);
      return { blueprintId: bp.id };
    }
    case "video": {
      const video = parseVideoInput(
        { videoUrl: job.videoUrl, filePath: job.filePath ? path.resolve(baseDir, job.filePath) : undefined },
        { allowLocalFiles: true },
      );
      const result = await service.analyzeVideo({ ...job, video });
      fs.mkdirSync(outDir, { recursive: true });
      if (result.task === "plan_edit") {
        writeBlueprintBundle(result.blueprint, outDir);
        fs.writeFileSync(
          path.join(outDir, "footage-notes.json"),
          JSON.stringify({ footageSummary: result.footageSummary, removed: result.removed }, null, 2),
        );
        return { blueprintId: result.blueprint.id };
      }
      if (result.task === "review_cut") {
        fs.writeFileSync(path.join(outDir, "review.json"), JSON.stringify(result.review, null, 2));
        fs.writeFileSync(path.join(outDir, "review.md"), reviewToMarkdown(result.review, job.title ?? "Cut review"));
      } else {
        fs.writeFileSync(path.join(outDir, "breakdown.json"), JSON.stringify(result.breakdown, null, 2));
        fs.writeFileSync(path.join(outDir, "breakdown.md"), breakdownToMarkdown(result.breakdown, job.title ?? "Video breakdown"));
      }
      return {};
    }
  }
}

export async function processInbox(
  service: ArchitectService,
  inboxDir: string,
  outboxDir: string,
  opts: { force?: boolean; log?: (msg: string) => void } = {},
): Promise<InboxResult[]> {
  const log = opts.log ?? (() => undefined);
  if (!fs.existsSync(inboxDir)) return [];
  const files = fs
    .readdirSync(inboxDir)
    .filter((f) => !SKIP.test(f) && (/\.(txt|md|json)$/i.test(f) || VIDEO_EXT.test(f)))
    .sort();
  const results: InboxResult[] = [];

  for (const name of files) {
    const file = path.join(inboxDir, name);
    if (!fs.statSync(file).isFile()) continue;
    const stem = path.basename(name, path.extname(name));
    const outDir = path.join(outboxDir, stem);
    const hash = hashFile(file);
    const statusFile = path.join(outDir, "job.json");
    if (!opts.force && fs.existsSync(statusFile)) {
      const prev = JSON.parse(fs.readFileSync(statusFile, "utf8"));
      if (prev.inputSha256 === hash && prev.status === "done") {
        results.push({ job: name, status: "skipped", outDir, blueprintId: prev.blueprintId });
        continue;
      }
    }
    log(`▶ ${name}`);
    let status: InboxResult;
    try {
      const job = jobFromFile(file, inboxDir);
      const out = await runJob(service, job, outDir, inboxDir);
      status = { job: name, status: "done", outDir, ...out };
      log(`  ✓ ${path.relative(process.cwd(), outDir)}`);
    } catch (err) {
      status = { job: name, status: "error", outDir, error: err instanceof Error ? err.message : String(err) };
      log(`  ✗ ${status.error}`);
    }
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(
      statusFile,
      JSON.stringify({ input: name, inputSha256: hash, finishedAt: new Date().toISOString(), ...status, outDir: undefined }, null, 2),
    );
    results.push(status);
  }
  return results;
}
