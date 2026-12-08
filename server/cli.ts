/**
 * Video Architect CLI — lets any agent with a shell (Claude Code, Grok,
 * Codex, CI) drive the app without running a server.
 *
 *   npm run va -- <command> [args] [flags]
 *
 * Every command prints JSON to stdout (except `export` to a terminal and
 * `help`). Errors print {"error": {...}} to stderr and exit 1.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  EXPORT_FORMATS,
  ExportFormatSchema,
  ProductionSettingsSchema,
  SegmentOperationSchema,
  VideoTaskSchema,
  type ProductionSettingsInput,
} from "../src/core";
import { createService } from "./context";
import { processInbox } from "./inbox";
import { summarize } from "./mcp";
import { breakdownToMarkdown, reviewToMarkdown, writeBlueprintBundle } from "./reports";
import { parseVideoInput } from "./video";

const HELP = `Video Architect CLI

Usage: npm run va -- <command> [args] [flags]

Planning
  analyze <script.txt|->          Plan a script (Gemini if GEMINI_API_KEY set, else heuristic)
      --mode auto|ai|heuristic  --title "..."
  video <youtube-url|https-url|file>  Gemini watches the video (frames + audio)
      --task plan_edit|review_cut|breakdown  (default plan_edit)
      --instructions "..."  --blueprint <id>  --sample-fps 2  --title "..."
  from-segments <draft.json|->    Your own segments: {"title","segments":[{"segment":"..."}]}
  import <blueprint.json|->       Import a v2 or legacy v1 blueprint

Editing
  get <id> [--full]               Show a blueprint (summary by default)
  list                            List stored blueprints
  edit <id> <ops.json|->          Apply operations: [{"op":"update","segmentId":"seg_001","patch":{...}}]
      --rev <n>                   Fail if the blueprint moved past revision n
  retime <id>                     Re-time with new settings (see settings flags)
  delete <id>

Output
  export <id> <format|all> [-o path]  Formats: ${EXPORT_FORMATS.join(", ")}
      --media-prefix /path/to/media/  --ext mov  --source-media interview.mp4
  inbox [--dir inbox] [--out outbox] [--force]  Process git inbox jobs (see AGENTS.md)
  capabilities                    What this install can do (AI on/off, formats, defaults)

Settings flags (analyze, video, from-segments, import, retime)
  --fps 29.97 --aspect 9:16 --platform tiktok --wpm 170 --target 45
  --hook-min 3 --hook-max 5 --seg-min 2 --seg-max 4 --model veo-3.1
  --settings '{"fps":30,...}'
`;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readInput(arg: string | undefined): string {
  if (!arg) throw new Error("Missing input file (or '-' for stdin).");
  if (arg === "-") return fs.readFileSync(0, "utf8");
  return fs.readFileSync(path.resolve(arg), "utf8");
}

function out(data: unknown) {
  process.stdout.write(JSON.stringify(data, null, 2) + "\n");
}

async function main() {
  const { values: f, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      mode: { type: "string" },
      title: { type: "string" },
      task: { type: "string" },
      instructions: { type: "string" },
      blueprint: { type: "string" },
      "sample-fps": { type: "string" },
      full: { type: "boolean" },
      rev: { type: "string" },
      output: { type: "string", short: "o" },
      "media-prefix": { type: "string" },
      ext: { type: "string" },
      "source-media": { type: "string" },
      dir: { type: "string" },
      out: { type: "string" },
      force: { type: "boolean" },
      settings: { type: "string" },
      fps: { type: "string" },
      aspect: { type: "string" },
      platform: { type: "string" },
      wpm: { type: "string" },
      target: { type: "string" },
      "hook-min": { type: "string" },
      "hook-max": { type: "string" },
      "seg-min": { type: "string" },
      "seg-max": { type: "string" },
      model: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...args] = positionals;
  if (!command || f.help || command === "help") {
    process.stdout.write(HELP);
    return;
  }

  const num = (v?: string) => (v === undefined ? undefined : Number(v));
  const settings: ProductionSettingsInput = ProductionSettingsSchema.partial().parse(
    Object.fromEntries(
      Object.entries({
        ...(f.settings ? JSON.parse(f.settings) : {}),
        fps: num(f.fps),
        aspectRatio: f.aspect,
        platform: f.platform,
        wordsPerMinute: num(f.wpm),
        targetDurationSec: num(f.target),
        hookMinSec: num(f["hook-min"]),
        hookMaxSec: num(f["hook-max"]),
        segmentMinSec: num(f["seg-min"]),
        segmentMaxSec: num(f["seg-max"]),
        generativeModel: f.model,
      }).filter(([, v]) => v !== undefined),
    ),
  );

  const service = createService(root);
  const exportOpts = { mediaPathPrefix: f["media-prefix"], mediaExtension: f.ext, sourceMediaName: f["source-media"] };

  switch (command) {
    case "capabilities":
      return out({ ...service.capabilities(), defaultSettings: ProductionSettingsSchema.parse({}), exportFormats: EXPORT_FORMATS });

    case "analyze": {
      const bp = await service.analyzeScript({
        script: readInput(args[0]),
        title: f.title,
        mode: (f.mode as "auto" | "ai" | "heuristic") ?? "auto",
        settings,
      });
      return out(summarize(bp));
    }

    case "video": {
      const src = args[0];
      if (!src) throw new Error("Usage: video <youtube-url|https-url|file> --task plan_edit|review_cut|breakdown");
      const isUrl = /^https?:\/\//i.test(src);
      const video = parseVideoInput(isUrl ? { videoUrl: src } : { filePath: src }, { allowLocalFiles: true });
      const result = await service.analyzeVideo({
        video,
        task: VideoTaskSchema.parse(f.task ?? "plan_edit"),
        title: f.title,
        instructions: f.instructions,
        blueprintId: f.blueprint,
        sampleFps: num(f["sample-fps"]),
        settings,
      });
      if (f.output) {
        const dir = path.resolve(f.output);
        fs.mkdirSync(dir, { recursive: true });
        if (result.task === "plan_edit") writeBlueprintBundle(result.blueprint, dir, exportOpts);
        else if (result.task === "review_cut") fs.writeFileSync(path.join(dir, "review.md"), reviewToMarkdown(result.review));
        else fs.writeFileSync(path.join(dir, "breakdown.md"), breakdownToMarkdown(result.breakdown));
      }
      return out(result.task === "plan_edit" ? { ...result, blueprint: summarize(result.blueprint) } : result);
    }

    case "from-segments": {
      const { settings: s2, script, ...draft } = JSON.parse(readInput(args[0]));
      return out(summarize(service.createFromDraft({ draft, script, settings: { ...s2, ...settings } })));
    }

    case "import":
      return out(summarize(service.importBlueprint(JSON.parse(readInput(args[0])), settings)));

    case "get": {
      const bp = service.get(args[0]);
      return out(f.full ? bp : summarize(bp));
    }

    case "list":
      return out({ blueprints: service.list(200) });

    case "edit": {
      const raw = JSON.parse(readInput(args[1]));
      const ops = SegmentOperationSchema.array().parse(Array.isArray(raw) ? raw : (raw.operations ?? [raw]));
      return out(summarize(service.editSegments(args[0], ops, num(f.rev))));
    }

    case "retime":
      return out(summarize(service.retime(args[0], settings, num(f.rev))));

    case "delete":
      service.delete(args[0]);
      return out({ deleted: args[0] });

    case "export": {
      const [id, format] = args;
      if (!id || !format) throw new Error(`Usage: export <id> <${EXPORT_FORMATS.join("|")}|all> [-o path]`);
      if (format === "all") {
        const dir = path.resolve(f.output ?? path.join("exports", id));
        return out({ files: writeBlueprintBundle(service.get(id), dir, exportOpts) });
      }
      const result = service.export(id, ExportFormatSchema.parse(format), exportOpts);
      if (f.output) {
        fs.mkdirSync(path.dirname(path.resolve(f.output)), { recursive: true });
        fs.writeFileSync(path.resolve(f.output), result.content);
        return out({ file: path.resolve(f.output), mimeType: result.mimeType });
      }
      process.stdout.write(result.content);
      return;
    }

    case "inbox": {
      const results = await processInbox(service, path.resolve(f.dir ?? "inbox"), path.resolve(f.out ?? "outbox"), {
        force: f.force,
        log: (m) => process.stderr.write(m + "\n"),
      });
      out({ results });
      if (results.some((r) => r.status === "error")) process.exitCode = 1;
      return;
    }

    default:
      throw new Error(`Unknown command "${command}". Run: npm run va -- help`);
  }
}

main().catch((err) => {
  const e = err as { code?: string; status?: number; issues?: unknown };
  process.stderr.write(
    JSON.stringify({ error: { code: e.code ?? (e.issues ? "INVALID_INPUT" : (err as Error)?.name === "VideoInputError" ? "INVALID_VIDEO" : "ERROR"), message: err instanceof Error ? err.message : String(err) } }, null, 2) + "\n",
  );
  process.exit(1);
});
