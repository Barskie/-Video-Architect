---
name: video-architect
description: Plan, review and assemble AI-assisted video edits with this repo — script or raw footage to a timed blueprint with a 3-5s hook, B-roll prompts and NLE timelines (OTIO/FCPXML/XML/EDL). Use when the user wants a video planned, footage cut down, an edit reviewed, a reference video broken down, or timelines/captions exported.
---

# Video Architect workflow

Use the `video-architect` MCP tools if they are loaded. Otherwise run the CLI, `npm run va -- <command>`, which prints JSON.
Run `npm ci` first if `node_modules/` is missing.

1. **Check capabilities**: `get_capabilities` / `npm run va -- capabilities`.
   If `videoUnderstanding` is null, video tasks are unavailable. Tell the user to set `GEMINI_API_KEY` in `.env.local`.
2. **Plan**
   - Script: `analyze_script` / `npm run va -- analyze <file|-> --platform <p>`.
   - Footage: `analyze_video` task `plan_edit` / `npm run va -- video <url|file> --task plan_edit`.
     Gemini watches it, drops dead air and bad takes, and returns source in/out points.
   - Already have segments: `create_blueprint_from_segments` / `npm run va -- from-segments draft.json`.
3. **QA loop**: for every `qa` item with level `warning` or `error`, fix it with `edit_segments`
   (pass `expectedRevision`). The hook must finish within 3-5 s. Show the user the before and after.
4. **Generate B-roll**: `export_blueprint` format `generation_jsonl`. Each line is a text-to-video job; save the
   output as its `outputFile`.
5. **Deliver**: export `otio` (plus `fcpxml` for Final Cut or `fcp7xml` for Premiere/Resolve) and `srt`.
   With the CLI: `npm run va -- export <id> all -o exports/<name>`.
6. **Review a render**: `analyze_video` task `review_cut` with `blueprintId`. Apply the high-severity fixes first.

Ask for platform and aspect ratio only if they're unclear. Default to 9:16 for TikTok, Reels and Shorts.
Don't invent timestamps; the server computes all timing.
