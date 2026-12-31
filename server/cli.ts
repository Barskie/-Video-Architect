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
  ProductionSettingsSchema, SettingsPatchSchema,
  SegmentOperationSchema,
  VideoTaskSchema,
  type ProductionSettingsInput,
} from "../src/core";
import { CLIP_SOURCES, type ClipSource, type Orientation } from "./clips";
import { createService, dataHome } from "./context";
import { findFfmpeg } from "./ffmpeg";
import { KEY_INFO, KEY_NAMES, keysFile, readHidden, savedKeyNames, writeKeys } from "./keys";
import { renderKit } from "./kit";
import { MEDIA_EXTENSIONS, isMediaId, kindFromName } from "./media";
import type { RenderRequest } from "./pipeline";
import { relaunchBehindProxy } from "./proxy";
import { findFont } from "./render";
import { processInbox } from "./inbox";
import { summarize } from "./mcp";
import { breakdownToMarkdown, reviewToMarkdown, writeBlueprintBundle } from "./reports";
import { parseVideoInput } from "./video";
import { YTDLP_MISSING, findYtDlp, installYtDlp } from "./ytdlp";

const HELP = `Video Architect CLI

Usage: npm run va -- <command> [args] [flags]
   or: npx -y github:Barskie/-Video-Architect <command> [args] [flags]

First time: save your API keys (hidden input, stored in ~/.video-architect/.env)
  setup                           Asks for each key; Enter keeps the current one, "-" removes it
  setup GEMINI_API_KEY            Just that key  (echo "$KEY" | … setup GEMINI_API_KEY --stdin)

One step: get a video back
  make <script.txt|footage.mp4|https-url|->  Plan + voice + render an MP4
      -o video.mp4  --script "inline text"  --instructions "..." (footage)
      plus any render and settings flags below

Find B-roll (real clips; works on its own or next to an edit you already have)
  broll <script.txt|transcript.srt|->  Clip options for every moment of a script or transcript
      -o folder                   Download the best clip for each, plus broll.json (times) and credits.md
      --options 3  --max-moments 30
  clips find "<words>"            Search YouTube, Giphy, Pexels, Pixabay, Wikimedia, NASA
      --kind video|image  --orientation portrait|landscape|square  --limit 12
  clips look <ref|link|file> [-o sheet.jpg]   Frames with their times, as one picture
  clips pull <ref|link>... [-o folder]        Download clips (web videos: 15s unless --duration)
      --start 12.5  --duration 4   (look and pull)
  --sources youtube,giphy,...  --rights any|reusable   (broll and clips find)
  install-ytdlp                   Installs yt-dlp, needed for YouTube and other web videos

Edit kit (a folder an AI editor can work in)
  kit <blueprintId|script.txt> -o folder   Clips, voice, captions, credits, edit.json, preview.mp4
      plus the render flags below
  render-kit <folder> [-o final.mp4]       New MP4 from the folder's edit.json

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

Media (local files the renderer can use)
  media add <file|https-url> [--copy] [--name n]   Add footage/B-roll/image/music → med_ id
  media list | media rm <med_id>
  attach <id> <segmentId> <file|url|med_id>   Use this media as the shot's B-roll

Output
  render <id> [-o video.mp4]      Render the blueprint to an MP4 (ffmpeg)
      --source footage.mp4   A-roll for rough cuts (defaults to the planned footage)
      --broll-dir dir        Folder of <segmentId>.mp4/.png clips (e.g. generated B-roll)
      --voiceover auto|gemini|system|none  --voice Kore  --voice-style "energetic"
      --no-fit (keep timing instead of fitting shots to the voice)
      --find-broll                Fill empty shots with real clips found online (free)
          --sources pexels,wikimedia,...  --rights reusable|any (default reusable)
      --generate-broll [--max-clips 8]  Generate B-roll for empty shots (paid; needs a provider key)
          --broll-provider auto|veo|fal|higgsfield|openrouter  --broll-model <id>  --broll-kind video|image
      --music track.mp3 [--music-volume 0.12]  --no-captions  --no-titles
      --quality draft|standard|high
  export <id> <format|all> [-o path]  Formats: ${EXPORT_FORMATS.join(", ")}
      --media-prefix /path/to/media/  --ext mov  --source-media interview.mp4
  inbox [--dir inbox] [--out outbox] [--force]  Process git inbox jobs (see AGENTS.md)
  capabilities                    What this install can do (AI on/off, formats, defaults)
  doctor                          Check ffmpeg, AI keys, voice, B-roll providers and where data is stored

Servers
  mcp                             MCP over stdio (for Claude Desktop, OpenClaw, Cursor, Grok CLI...)
  serve [--port 3000]             Web app + REST API + remote MCP at /mcp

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
  if (relaunchBehindProxy()) return;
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
      script: { type: "string" },
      source: { type: "string" },
      "broll-dir": { type: "string" },
      voiceover: { type: "string" },
      voice: { type: "string" },
      "voice-style": { type: "string" },
      "no-fit": { type: "boolean" },
      "no-captions": { type: "boolean" },
      "no-titles": { type: "boolean" },
      quality: { type: "string" },
      "generate-broll": { type: "boolean" },
      "find-broll": { type: "boolean" },
      sources: { type: "string" },
      rights: { type: "string" },
      kind: { type: "string" },
      orientation: { type: "string" },
      limit: { type: "string" },
      start: { type: "string" },
      duration: { type: "string" },
      frames: { type: "string" },
      options: { type: "string" },
      "max-moments": { type: "string" },
      "max-clips": { type: "string" },
      "broll-provider": { type: "string" },
      "broll-model": { type: "string" },
      "broll-kind": { type: "string" },
      music: { type: "string" },
      "music-volume": { type: "string" },
      copy: { type: "boolean" },
      name: { type: "string" },
      port: { type: "string" },
      stdin: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...args] = positionals;
  if (!command || f.help || command === "help") {
    process.stdout.write(HELP);
    return;
  }

  const num = (v?: string) => (v === undefined ? undefined : Number(v));
  const settings: ProductionSettingsInput = SettingsPatchSchema.parse(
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

  if (command === "setup") return setupKeys(args[0], Boolean(f.stdin));

  if (command === "install-ytdlp") {
    const r = await installYtDlp();
    return out({ installed: r.path, version: findYtDlp()?.version ?? null, sha256: r.sha256 });
  }
  const clipSources = f.sources?.split(",").map((s) => s.trim()).filter(Boolean) as ClipSource[] | undefined;
  const badSource = clipSources?.find((s) => !CLIP_SOURCES.includes(s));
  if (badSource) throw new Error(`Unknown source "${badSource}". Sources: ${CLIP_SOURCES.join(", ")}`);
  if (f.rights && f.rights !== "any" && f.rights !== "reusable") throw new Error("--rights is any or reusable");
  const rights = f.rights as "any" | "reusable" | undefined;

  // Long-running servers.
  if (command === "mcp") {
    const { runStdioServer } = await import("./stdio");
    return runStdioServer(root);
  }
  if (command === "serve") {
    const { startWebServer } = await import("./web");
    return startWebServer(root, { port: num(f.port) });
  }

  const service = createService(root);
  const progress = (m: string) => process.stderr.write(`· ${m}\n`);
  const renderReq: RenderRequest = {
    voiceover: (f.voiceover as RenderRequest["voiceover"]) ?? "auto",
    voice: f.voice,
    voiceStyle: f["voice-style"],
    fitToVoiceover: !f["no-fit"],
    captions: !f["no-captions"],
    titles: !f["no-titles"],
    quality: (f.quality as RenderRequest["quality"]) ?? "standard",
    findBroll: Boolean(f["find-broll"]),
    clipSources,
    clipRights: rights,
    generateBroll: Boolean(f["generate-broll"]),
    maxGeneratedClips: num(f["max-clips"]),
    brollProvider: f["broll-provider"] as RenderRequest["brollProvider"],
    brollModel: f["broll-model"],
    brollKind: f["broll-kind"] as RenderRequest["brollKind"],
    sourceMedia: f.source,
    music: f.music,
    musicVolume: num(f["music-volume"]),
    brollDir: f["broll-dir"],
  };
  const defaultVideoPath = (name: string) =>
    path.resolve("renders", `${name.replace(/[^\w-]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "video"}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "")}.mp4`);
  const exportOpts = { mediaPathPrefix: f["media-prefix"], mediaExtension: f.ext, sourceMediaName: f["source-media"] };

  switch (command) {
    case "make": {
      const src = args[0];
      let script = f.script;
      let video: string | undefined;
      if (!script) {
        if (!src) throw new Error("Usage: make <script.txt|footage.mp4|https-url|-> [-o video.mp4]  (or --script \"...\")");
        if (src === "-") script = fs.readFileSync(0, "utf8");
        else if (/^https?:\/\//i.test(src) || src.startsWith("med_")) video = src;
        else if (MEDIA_EXTENSIONS.includes(path.extname(src).toLowerCase()) && kindFromName(src).kind === "video") video = src;
        else script = readInput(src);
      }
      const outputPath = path.resolve(f.output ?? defaultVideoPath(f.title ?? (src && src !== "-" ? path.parse(src).name : "video")));
      const result = await service.makeNow(
        { ...renderReq, script, video, instructions: f.instructions, title: f.title, settings },
        { allowLocalFiles: true, outputPath, onProgress: progress },
      );
      return out({ video: result.path, ...result });
    }

    case "render": {
      const id = args[0];
      if (!id) throw new Error("Usage: render <blueprintId> [-o video.mp4]");
      const outputPath = path.resolve(f.output ?? defaultVideoPath(service.get(id).title));
      const result = await service.renderNow(id, renderReq, { allowLocalFiles: true, outputPath, onProgress: progress });
      return out({ video: result.path, ...result });
    }

    case "broll": {
      const src = args[0];
      if (!src) throw new Error("Usage: broll <script.txt|transcript.srt|-> [-o folder]");
      return out(
        await service.brollNow(
          { text: readInput(src), title: f.title, settings, mode: f.output ? "pull" : "options", outputDir: f.output, sources: clipSources, rights, optionsPerMoment: num(f.options), maxMoments: num(f["max-moments"]) },
          progress,
        ),
      );
    }

    case "clips": {
      const [sub, ...refs] = args;
      if (sub === "find" && refs.length) {
        return out(
          await service.withMedia(() =>
            service.clips.find({ query: refs.join(" "), sources: clipSources, rights, kind: f.kind as "video" | "image", orientation: f.orientation as Orientation, limit: num(f.limit) }, true),
          ),
        );
      }
      if (sub === "look" && refs[0]) {
        const local = !isMediaId(refs[0]) && !/^[a-z]{2,}:/i.test(refs[0]) ? path.resolve(refs[0]) : undefined;
        if (local && !fs.existsSync(local)) throw Object.assign(new Error(`File not found: ${refs[0]}`), { code: "NOT_FOUND" });
        const { image, ...info } = await service.withMedia(() => service.clips.look({ ref: refs[0], startSec: num(f.start), durationSec: num(f.duration), frames: num(f.frames) }, true, local));
        const file = path.resolve(f.output ?? "clip-frames.jpg");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, image);
        return out({ image: file, ...info });
      }
      if (sub === "pull" && refs.length) {
        const clips = [];
        for (const ref of refs) {
          progress(`Pulling ${ref}`);
          const rec = await service.withMedia(() => service.clips.pull({ ref, startSec: num(f.start), durationSec: num(f.duration) }, true));
          const file = f.output ? service.media.copyTo(rec.id, f.output, path.parse(rec.name).name) : service.media.filePath(rec.id);
          clips.push({ clip: ref, mediaId: rec.id, file, durationSec: rec.durationSec, width: rec.width, height: rec.height, credit: rec.credit });
        }
        return out({ clips });
      }
      throw new Error('Usage: clips find "<words>" | clips look <ref|link|file> | clips pull <ref|link>...');
    }

    case "kit": {
      const src = args[0];
      if (!src) throw new Error("Usage: kit <blueprintId|script.txt> -o folder");
      const id = src.startsWith("bp_") ? src : (await service.analyzeScript({ script: readInput(src), title: f.title, settings })).id;
      const { brollDir, ...req } = renderReq;
      return out(await service.kitNow(id, { ...req, ...(brollDir ? { brollDir } : {}), outputDir: f.output }, progress));
    }

    case "render-kit": {
      if (!args[0]) throw new Error("Usage: render-kit <folder> [-o final.mp4]");
      const r = await renderKit(args[0], { outputPath: f.output, quality: renderReq.quality, onProgress: progress });
      return out({ video: r.path, durationSec: r.durationSec, width: r.width, height: r.height, bytes: r.bytes, warnings: r.warnings });
    }

    case "media": {
      const [sub, target] = args;
      if (sub === "list") return out({ media: service.media.list() });
      if (sub === "rm" || sub === "delete") {
        if (!service.media.delete(target ?? "")) throw Object.assign(new Error(`Media ${target} not found`), { code: "NOT_FOUND" });
        return out({ deleted: target });
      }
      if (sub === "add") {
        if (!target) throw new Error("Usage: media add <file|https-url> [--copy] [--name n]");
        const rec = await service.withMedia(() =>
          /^https?:\/\//i.test(target) ? service.media.addUrl(target) : service.media.addLocalFile(target, { copy: f.copy, name: f.name }),
        );
        return out(rec);
      }
      throw new Error("Usage: media add|list|rm");
    }

    case "attach": {
      const [id, segmentId, ref] = args;
      if (!id || !segmentId || !ref) throw new Error("Usage: attach <blueprintId> <segmentId> <file|https-url|med_id>");
      let media = ref;
      if (!ref.startsWith("med_") && !/^https?:\/\//i.test(ref)) media = (await service.withMedia(() => service.media.addLocalFile(ref))).id;
      return out(summarize(service.editSegments(id, [{ op: "update", segmentId, patch: { media } }], num(f.rev))));
    }

    case "doctor": {
      const caps = service.capabilities();
      const ff = findFfmpeg();
      return out({
        ok: Boolean(ff),
        dataDir: dataHome(root),
        ffmpeg: ff ? { path: ff.path, version: ff.version, h264: ff.h264, captions: ff.drawtext ? "drawtext" : ff.ass ? "libass" : null } : null,
        font: findFont(),
        keysFile: keysFile(),
        savedKeys: [...savedKeyNames()],
        planner: caps.aiPlanner,
        gemini: caps.videoUnderstanding ? { video: caps.videoUnderstanding.model, tts: service.planner.ttsModel, veo: service.planner.veoModel } : null,
        voiceover: caps.rendering?.voiceover ?? null,
        clipSources: caps.clipSources,
        ytdlp: findYtDlp(),
        brollGenerators: caps.generators,
        hints: [
          ff ? null : "Install ffmpeg (macOS: brew install ffmpeg · Ubuntu: sudo apt install ffmpeg · Windows: winget install ffmpeg) or set FFMPEG_PATH.",
          caps.videoUnderstanding ? null : "Run `npx -y github:Barskie/-Video-Architect setup` to save GEMINI_API_KEY: it turns on video watching, AI voiceover, AI planning and Veo B-roll.",
          caps.aiPlanner ? null : "No AI planner key: an AI agent can still plan the shots itself (create_blueprint_from_segments / from-segments). `setup` saves ANTHROPIC_API_KEY, OPENAI_API_KEY or OPENROUTER_API_KEY for server-side planning.",
          findYtDlp() ? null : YTDLP_MISSING,
          caps.clipSources.some((s) => s.ready && ["pexels", "pixabay"].includes(s.source)) ? null : "For good stock clips, save a free PEXELS_API_KEY and/or PIXABAY_API_KEY with `setup`. GIPHY_API_KEY (free) adds memes and reactions. Wikimedia and NASA work without a key.",
          caps.generators.length ? null : "Optional: FAL_KEY, HF_API_KEY_ID/HF_API_KEY_SECRET or OPENROUTER_API_KEY add more image/video models for generated B-roll.",
          caps.rendering?.voiceover ? null : "No voice available: set GEMINI_API_KEY, or install espeak-ng (Linux) for an offline voice.",
        ].filter(Boolean),
      });
    }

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

/** `setup`: saves API keys to the keys file with hidden input. Never prints a value. */
async function setupKeys(only: string | undefined, fromStdin: boolean): Promise<void> {
  const names = only ? [only.toUpperCase()] : [...KEY_NAMES];
  for (const n of names) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(n)) throw new Error(`Not a key name: ${n}. Keys: ${KEY_NAMES.join(", ")}`);
  }
  const file = keysFile();
  if (fromStdin) {
    if (names.length !== 1) throw new Error("--stdin needs one key name: setup GEMINI_API_KEY --stdin");
    const value = fs.readFileSync(0, "utf8").trim();
    if (!value) throw new Error("No value on stdin.");
    writeKeys({ [names[0]]: value }, file);
    process.stdout.write(JSON.stringify({ saved: names, file }, null, 2) + "\n");
    return;
  }
  if (!process.stdin.isTTY) {
    throw new Error("setup asks for keys in a terminal. Run it yourself, or pipe one key in: echo \"$KEY\" | … setup GEMINI_API_KEY --stdin");
  }
  const have = savedKeyNames(file);
  process.stderr.write(`Saving to ${file} (only you can read it). Typing is hidden.\nEnter keeps the current value, "-" removes it.\n\n`);
  const updates: Record<string, string | null> = {};
  for (const n of names) {
    const info = KEY_INFO[n as keyof typeof KEY_INFO];
    if (info) process.stderr.write(`${n}: ${info}\n`);
    const v = await readHidden(`  ${n} ${have.has(n) ? "(saved)" : "(not set)"}: `);
    if (v === "-") updates[n] = null;
    else if (v) updates[n] = v;
  }
  if (Object.keys(updates).length) writeKeys(updates, file);
  process.stdout.write(
    JSON.stringify({ saved: Object.keys(updates).filter((k) => updates[k]), removed: Object.keys(updates).filter((k) => !updates[k]), file }, null, 2) + "\n",
  );
}
