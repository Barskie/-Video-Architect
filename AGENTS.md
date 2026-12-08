# AGENTS.md — operating Video Architect as an AI agent

This file is for AI agents (Claude, Grok, Codex, Cursor…) that clone this repo and use it **on their own**.
Humans: see README.md.

Video Architect turns a **script** or **video footage** into a frame-accurate edit plan ("blueprint"):
2-4 s visual segments, a 3-5 s hook, B-roll ideas, stock/meme search links, text-to-video prompts,
and timelines for Premiere / Resolve / Final Cut / OpenTimelineIO.

## 1. Setup (once per checkout)

```bash
npm ci
cp .env.example .env.local   # then set GEMINI_API_KEY=... in .env.local
npm run va -- capabilities   # check: aiPlanner / videoUnderstanding should be non-null
```

**GEMINI_API_KEY matters.** Gemini is the model that *watches* video (frames + audio), so every video
task needs it. Without a key you still get heuristic script planning and can submit your own segments,
but there is no AI planning and no video understanding. Never commit `.env.local`.

## 2. Pick an interface

| You are… | Use |
|---|---|
| An agent with a shell in this repo (Claude Code, Grok Build, Codex) | **CLI**: `npm run va -- <command>` — JSON on stdout |
| Claude Code in this repo | MCP is pre-wired: `.mcp.json` starts the stdio server, tools appear as `video-architect` |
| A hosted bot with no shell (Grok API, Claude API, ChatGPT) | **Remote MCP** at `https://<host>/mcp`, or REST (`/api/v1/openapi.json`) |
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
```

Operations for `edit`: `update {segmentId, patch}`, `insert {afterSegmentId?, segment}`, `delete {segmentId}`,
`move {segmentId, toIndex}`, `split {segmentId, atText}`. `patch.durationSec` locks a duration; `null` unlocks it.

Errors go to stderr as `{"error":{"code","message"}}` with exit code 1.
Codes: `AI_UNAVAILABLE` (no key), `AI_FAILED`, `INVALID_VIDEO`, `INVALID_INPUT`, `NOT_FOUND`, `REVISION_CONFLICT`.

## 4. Recommended workflow

1. **Plan**: `analyze` (script) or `video --task plan_edit` (footage).
2. **QA**: read `qa[]` in the output and fix every `warning`/`error` with `edit`:
   - `HOOK_TOO_LONG`: the hook must land within 3-5 s (`hookMinSec`/`hookMaxSec`). Tighten it or split it into fast cuts.
   - `SEGMENT_TOO_LONG`: split it at a natural phrase.
   - `SCRIPT_MISMATCH`: the AI dropped or rewrote lines. Restore them.
   - `PACE_TOO_FAST`: trim the script or raise `--target`.
3. **Generate B-roll**: `export <id> generation_jsonl`. Run each line through a text-to-video model and save the
   result as its `outputFile` (`<segmentId>.mp4`).
4. **Assemble**: `export <id> otio|fcpxml|fcp7xml|edl`. Clips point at `<segmentId>.mp4` (plus the source
   footage for A-roll), so generated media relinks automatically. Use `--media-prefix` for a folder or CDN path.
5. **Review**: render the cut and run `video <file> --task review_cut --blueprint <id>`. Apply the fixes, repeat.

## 5. Git inbox (no shell, no server)

Commit a file to `inbox/` on any branch. The **Video Architect inbox** GitHub Action processes it and
commits results to `outbox/<file-name>/`. Pull to read them. Accepted inputs:

- `inbox/<name>.txt` or `.md`: a script.
- `inbox/<name>.json`: a job spec (see `examples/jobs/`):
  - `{"type":"script","script":"…","settings":{"platform":"tiktok"}}`
  - `{"type":"video","task":"plan_edit|review_cut|breakdown","videoUrl":"https://youtu.be/…","instructions":"…"}`
  - `{"type":"segments","title":"…","segments":[{"segment":"…"}]}`
  - `{"type":"import","blueprint":{…}}`

Outputs in `outbox/<name>/`: `blueprint.json`, `timeline.{otio,fcpxml,xml,edl}`, `captions.{srt,vtt}`,
`shotlist.{csv,md}`, `generation.jsonl` (or `review.md` / `breakdown.md` for those tasks), and `job.json` with
the status and any error. Jobs whose input hasn't changed are skipped. Run it locally with `npm run inbox`.

The repo needs a `GEMINI_API_KEY` Actions secret for AI and video jobs.

## 6. Rules for agents changing this repo

- Run `npm test` and `npm run lint` before committing. Both must pass.
- Core logic (schemas, timing, exporters) lives in `src/core/` and is shared by the UI, API, MCP and CLI.
  Change it there, not in a copy.
- Do not commit secrets, `.env.local`, `.data/` or large videos. Put source footage on YouTube or a URL instead.
- Keep `outbox/` changes limited to job results; don't hand-edit generated timelines.
