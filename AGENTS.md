# AGENTS.md — operating Video Architect as an AI agent

This file is for AI agents (Grok Bot, Claude, Codex, Cursor…) that clone this repo and use it **on their own**.
Humans: see README.md.

Video Architect turns a **script** or **video footage** into a frame-accurate edit plan ("blueprint"):
2-4 s visual segments, a 3-5 s hook, B-roll ideas, stock/meme search links, text-to-video prompts,
and timelines for Premiere / Resolve / Final Cut / OpenTimelineIO. It also **renders the finished MP4**
(voiceover, captions, your B-roll or Veo clips, A-roll cut from footage) with ffmpeg.

**Fastest path when the user wants a video back:**

```bash
npx -y github:Barskie/-Video-Architect make script.txt -o video.mp4 --platform tiktok   # no clone needed
npm run va -- make ./raw-footage.mov -o cut.mp4 --instructions "under 45s"            # inside a clone
```

**Just need clips?** (works next to any edit, no plan or render)

```bash
npx -y github:Barskie/-Video-Architect clips find "crowded subway platform"       # refs from every ready source
npx -y github:Barskie/-Video-Architect clips look youtube:ID -o frames.jpg         # open the picture: frames + times
npx -y github:Barskie/-Video-Architect clips pull youtube:ID --start 42 --duration 4 -o ./broll
npx -y github:Barskie/-Video-Architect broll transcript.srt -o ./broll             # clips + broll.json (times) + credits.md
```

Then give the user the MP4 path (or, from a remote server, `video.downloadUrl`).

## 1. Setup (once per checkout)

```bash
npm ci
cp .env.example .env.local   # then set GEMINI_API_KEY=... in .env.local
npm run va -- doctor         # checks Node, ffmpeg, Gemini key, voice engines
```

No clone? Every command also runs as `npx -y github:Barskie/-Video-Architect <command>`; data then lives in
`~/.video-architect` (key in `~/.video-architect/.env`).

**ffmpeg** renders videos. `npm install` fetches a static build when it can; otherwise install it
(`brew install ffmpeg`, `sudo apt install ffmpeg`, `winget install ffmpeg`) or set `FFMPEG_PATH`.

**You are the planner.** With no AI key on the server, split the script into shots yourself and send them with
`from-segments` / `create_blueprint_from_segments`; the server times, checks and renders them. No key needed.

**Keys** are optional and the user saves them, never you: `npx -y github:Barskie/-Video-Architect setup` (hidden
typing, saved to `~/.video-architect/.env`, read by every mode). `GEMINI_API_KEY` is the only one that *watches*
video (frames + audio), so footage tasks (`video`, rough cuts, reviews) need it, plus it gives the AI voice and Veo.
`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `OPENROUTER_API_KEY` let the server plan scripts itself. Without any key you
still render with captions, title cards and the computer's built-in voice. Never commit `.env.local`.

## 2. Pick an interface

| You are… | Use |
|---|---|
| An agent with a shell in this repo (Claude Code, Grok Build, Codex, OpenClaw) | **CLI**: `npm run va -- <command>` — JSON on stdout |
| An agent with a shell and no clone | **CLI via npx**: `npx -y github:Barskie/-Video-Architect <command>` |
| Claude Code in this repo | MCP is pre-wired: `.mcp.json` starts the stdio server, tools appear as `video-architect` |
| Claude Code anywhere | **Plugin**: `/plugin install video-architect --marketplace Barskie/-Video-Architect` (tools + skill) |
| Codex | **Plugin**: `codex plugin marketplace add Barskie/-Video-Architect`, then install it from `/plugins`; or `codex mcp add video-architect -- npx -y github:Barskie/-Video-Architect mcp` |
| Claude Desktop / Cursor / any local MCP client | stdio MCP: `{"command":"npx","args":["-y","github:Barskie/-Video-Architect","mcp"]}` — reads local files |
| A hosted bot with no shell (Grok API, Claude API, ChatGPT) | **Remote MCP** at `https://<host>/mcp`, or REST (`/api/v1/openapi.json`) |
| Grok Bot (its own cloud computer) | **stdio MCP by command** `npx -y github:Barskie/-Video-Architect mcp` + the skill in `plugins/video-architect/` |
| Claude chat (claude.ai → also in Claude Code) | **Custom connector** with URL `https://<host>/mcp/k/<API_TOKEN>` (README → *Claude chat and Claude Code*) |
| A bot that can only push to git | **Git inbox**: commit a job to `inbox/`, read results from `outbox/` (GitHub Action) |

## 3. CLI cheat-sheet

```bash
# Script → blueprint (Gemini if available, else heuristic)
npm run va -- analyze script.txt --platform tiktok --fps 29.97
echo "Your script…" | npm run va -- analyze - --title "My short"

# Gemini watches video. Sources: YouTube URL, https URL, or local file.
npm run va -- video "https://youtu.be/ID" --task plan_edit -o out/rough-cut     # raw footage → rough cut
npm run va -- video ./my-edit.mp4 --task review_cut --blueprint bp_xxx           # critique an edit
npm run va -- video "https://youtu.be/ID" --task breakdown -o out/reference      # copy a reference's style
#   --instructions "keep it under 60s"   --sample-fps 2  (tighter cut points, more tokens)

# You already planned the segments yourself (bring your own LLM)
npm run va -- from-segments draft.json      # {"title":"…","segments":[{"segment":"…"}]}

# Inspect / fix / conform
npm run va -- get bp_xxx                    # summary (add --full for everything)
npm run va -- edit bp_xxx ops.json --rev 1  # [{"op":"split","segmentId":"seg_002","atText":"but"}]
npm run va -- retime bp_xxx --fps 25 --aspect 9:16 --target 45

# Deliver
npm run va -- export bp_xxx all -o exports/my-short     # every format
npm run va -- export bp_xxx otio -o my-short.otio

# Get an MP4 back
npm run va -- make script.txt -o video.mp4              # script → plan → voice → render, one step
npm run va -- make raw.mov -o cut.mp4                   # footage → Gemini rough cut → render
npm run va -- render bp_xxx -o video.mp4                # render an existing blueprint
#   --voiceover auto|gemini|system|none  --voice Kore  --quality draft|standard|high
#   --no-captions  --no-titles  --no-fit (keep planned timing)
#   --source raw.mov (A-roll footage)  --broll-dir ./clips (<segmentId>.mp4 files)
#   --generate-broll --max-clips 4 (generates empty shots; costs money)  --music bed.mp3 --music-volume 0.15
#   --broll-provider auto|veo|fal|higgsfield|openrouter  --broll-model <id>  --broll-kind video|image

#   --find-broll [--sources pexels,wikimedia] [--rights any]   (real clips for empty shots; free)

# Real clips (sources: youtube giphy pexels pixabay wikimedia nasa, or any https link)
npm run va -- clips find "words" --rights reusable --orientation portrait
npm run va -- clips look <ref|link|file> -o frames.jpg --start 10 --duration 5
npm run va -- clips pull <ref|link>... --start 12 --duration 4 -o ./broll
npm run va -- broll script.txt|transcript.srt [-o ./broll]     # no -o = list options per moment
npm run va -- install-ytdlp                                     # needed for YouTube and other sites

# Edit kit: a folder to edit in
npm run va -- kit bp_xxx|script.txt -o ./edits/name --find-broll
npm run va -- render-kit ./edits/name -o final.mp4              # after changing edit.json

# Your own media
npm run va -- media add ~/clips/city.mp4                # → med_… (registered in place; --copy to copy it)
npm run va -- media list
npm run va -- attach bp_xxx seg_002 ~/clips/city.mp4    # file, https URL or med_… on one shot
```

Operations for `edit`: `update {segmentId, patch}`, `insert {afterSegmentId?, segment}`, `delete {segmentId}`,
`move {segmentId, toIndex}`, `split {segmentId, atText}`. `patch.durationSec` locks a duration; `null` unlocks it.

Errors go to stderr as `{"error":{"code","message"}}` with exit code 1.
Codes: `AI_UNAVAILABLE` (no key), `AI_FAILED`, `INVALID_VIDEO`, `INVALID_INPUT`, `NOT_FOUND`, `REVISION_CONFLICT`,
`FFMPEG_MISSING` (install ffmpeg), `INVALID_MEDIA`, `LOCAL_FILES_DISABLED` (a remote server can't read your paths:
upload the file instead), `VOICE_UNAVAILABLE`, `RENDER_FAILED`, `CLIP_SOURCE_UNAVAILABLE` (needs a key), `YTDLP_MISSING`
(run `install-ytdlp`), `PULL_FAILED`.

**MCP equivalents:** `find_clips`, `look_at_clip`, `pull_clip`, `broll_for_script`, `make_edit_kit`, `render_edit_kit`, `make_video {script|video}`, `render_video {blueprintId}`, `get_render {renderId, waitSec}`,
`add_media {filePath|url|base64}`, `list_media`, `broll_jobs`, `attach_media`, and for chat apps whose user's files
aren't on the server, `create_upload_link` → send the user the URL → `get_upload`. Render tools wait up to `waitSec` and otherwise return a
`renderId` to poll. Locally the result has `video.path`; remotely, `video.downloadUrl`.

## 4. Recommended workflow

1. **Plan**: `analyze` (script) or `video --task plan_edit` (footage).
2. **QA**: read `qa[]` in the output and fix every `warning`/`error` with `edit`:
   - `HOOK_TOO_LONG`: the hook must land within 3-5 s (`hookMinSec`/`hookMaxSec`). Tighten it or split it into fast cuts.
   - `SEGMENT_TOO_LONG`: split it at a natural phrase.
   - `SCRIPT_MISMATCH`: the AI dropped or rewrote lines. Restore them.
   - `PACE_TOO_FAST`: trim the script or raise `--target`.
3. **B-roll**: real clips first (`clips find|look|pull`, or `--find-broll`). Tell the user about clips marked `check`:
   someone else owns them. Or attach the user's clips/images with `attach` (or `edit` with `patch.media`), let a provider fill empty
   shots with `render --generate-broll --broll-provider veo|fal|higgsfield|openrouter`, or `export <id> generation_jsonl`
   and run each line through any text-to-video model, saving the result as its `outputFile` (`<segmentId>.mp4`) in a
   `--broll-dir`. Over MCP with your own generators (Higgsfield / OpenArt / fal MCPs): `broll_jobs` → generate →
   `attach_media` with the result URLs. Generation spends the user's credits: ask first.
4. **Render**: `render <id> -o video.mp4`. Shots without B-roll become captioned title cards, so you always get
   a watchable cut; read `warnings` in the result. For hand-finishing, `export <id> otio|fcpxml|fcp7xml|edl`
   instead (clips point at `<segmentId>.mp4`, so generated media relinks; `--media-prefix` for a folder or CDN).
5. **Review**: `video video.mp4 --task review_cut --blueprint <id>`. Apply the fixes, render again.

## 5. Git inbox (no shell, no server)

Commit a file to `inbox/` on any branch. The **Video Architect inbox** GitHub Action processes it and
commits results to `outbox/<file-name>/`. Pull to read them. Accepted inputs:

- `inbox/<name>.txt` or `.md`: a script.
- `inbox/<name>.mp4|.mov|…`: footage (keep it small; git isn't for big videos). Gemini plans a rough cut and it is rendered.
- `inbox/<name>.json`: a job spec (see `examples/jobs/`):
  - `{"type":"script","script":"…","settings":{"platform":"tiktok"}}`
  - `{"type":"video","task":"plan_edit|review_cut|breakdown","videoUrl":"https://youtu.be/…","instructions":"…"}`
  - `{"type":"segments","title":"…","segments":[{"segment":"…"}]}`
  - `{"type":"import","blueprint":{…}}`
  - Any job can add `"render": false` (plan only), or render options such as
    `"render": {"voiceover":"gemini","voice":"Puck","generateBroll":true,"brollDir":"clips"}` (paths relative to `inbox/`).

Outputs in `outbox/<name>/`: `blueprint.json`, `timeline.{otio,fcpxml,xml,edl}`, `captions.{srt,vtt}`,
`shotlist.{csv,md}`, `generation.jsonl` (or `review.md` / `breakdown.md` for those tasks), **`video.mp4`** with
`render.json`, and `job.json` with the status and any error. Videos over `INBOX_MAX_VIDEO_MB` (default 90) are not
committed; download them from the run's `inbox-videos` artifact. YouTube footage can be planned but not rendered:
commit the file itself. Jobs whose input hasn't changed are skipped. Run it locally with `npm run inbox`.

The repo needs a `GEMINI_API_KEY` Actions secret for AI and video jobs.

## 6. Rules for agents changing this repo

- Run `npm test` and `npm run lint` before committing. Both must pass (rendering tests need ffmpeg).
- Core logic (schemas, timing, exporters) lives in `src/core/` and is shared by the UI, API, MCP and CLI.
  Change it there, not in a copy.
- Do not commit secrets, `.env.local`, `.data/` or large videos. Put source footage on YouTube or a URL instead.
- Keep `outbox/` changes limited to job results; don't hand-edit generated timelines.
