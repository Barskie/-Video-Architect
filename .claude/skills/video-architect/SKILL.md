---
name: video-architect
description: Find real B-roll (YouTube, Giphy, Pexels, Pixabay, Wikimedia, NASA) for a script, transcript or edit in progress. Make, plan, review and assemble AI-assisted videos with this repo — script or raw footage to a rendered MP4 (voiceover, captions, B-roll, 3-5s hook) or to NLE timelines (OTIO/FCPXML/XML/EDL). Use when the user wants a video made or rendered, footage cut down, an edit reviewed, a reference video broken down, or timelines/captions exported.
---

# Video Architect workflow

Use the `video-architect` MCP tools if they are loaded. Otherwise run the CLI, `npm run va -- <command>`, which prints JSON.
Run `npm ci` first if `node_modules/` is missing. Outside a clone, use `npx -y github:Barskie/-Video-Architect <command>`.

**The user just wants the video?** One step: `make_video {script}` or `make_video {video: "<file|url|med_…>"}` /
`npm run va -- make <script.txt|footage.mp4> -o video.mp4`. Then hand back the MP4 path (or `video.downloadUrl`),
mention any `warnings`, and offer the QA and review steps below to improve it.

1. **Check capabilities**: `get_capabilities` / `npm run va -- doctor`.
   If `aiPlanner` is null, plan the shots yourself (step 2, last bullet): no key needed.
   If `videoUnderstanding` is null, video tasks are unavailable. The user can save `GEMINI_API_KEY` with
   `npx -y github:Barskie/-Video-Architect setup` (hidden input; never ask for the key in chat).
   If `rendering.ffmpeg` is null, rendering is unavailable until ffmpeg is installed; plans and exports still work.
2. **Plan**
   - Script: `analyze_script` / `npm run va -- analyze <file|-> --platform <p>`.
   - Footage: `analyze_video` task `plan_edit` / `npm run va -- video <url|file> --task plan_edit`.
     Gemini watches it, drops dead air and bad takes, and returns source in/out points.
   - Plan it yourself (best without a server key): split the script into 2-4 s shots, hook within 3-5 s, every word
     kept, and send them to `create_blueprint_from_segments` / `npm run va -- from-segments draft.json`.
3. **QA loop**: for every `qa` item with level `warning` or `error`, fix it with `edit_segments`
   (pass `expectedRevision`). The hook must finish within 3-5 s. Show the user the before and after.
4. **B-roll**: attach the user's own clips or images with `add_media` + `edit_segments` `patch.media`
   (CLI: `npm run va -- attach <id> <segId> <file>`). For empty shots, find real clips first, free:
   `find_clips` → `look_at_clip` → `pull_clip` with `segmentId`, or `findBroll: true` / `--find-broll`. Tell the user about
   clips marked `check` (someone else owns them). Only B-roll wanted, no video? `broll_for_script` / `npm run va -- broll`.
   Editing in a folder? `make_edit_kit` → change `edit.json` → `render_edit_kit`. Generating costs money, so ask first:
   - Server-side: `generateBroll: true` with `brollProvider` veo / fal / higgsfield / openrouter (whichever
     `get_capabilities.generators` lists), optional `brollModel`, `brollKind: "image"` for stills.
   - With your own image/video tools (Higgsfield, OpenArt, fal MCPs): `broll_jobs` gives each empty shot's prompt,
     duration and aspect ratio; generate them, then `attach_media` the result URLs.
   - Or export `generation_jsonl` for another text-to-video model.
5. **Render**: `render_video` (then `get_render` until done) / `npm run va -- render <id> -o video.mp4`.
   Footage blueprints need the footage (`sourceMedia`, already set when it came from a file or upload).
   For hand-finishing, also export `otio` (plus `fcpxml` for Final Cut or `fcp7xml` for Premiere/Resolve) and `srt`:
   `npm run va -- export <id> all -o exports/<name>`.
6. **Review the render**: `analyze_video` task `review_cut` with `blueprintId` on the MP4. Apply the high-severity fixes first, render again.

In a chat app talking to a remote server, the user's files aren't reachable: call `create_upload_link`, give them
the URL, then `get_upload` for the `med_` ids. Share finished videos as `video.downloadUrl`.

Ask for platform and aspect ratio only if they're unclear. Default to 9:16 for TikTok, Reels and Shorts.
Don't invent timestamps; the server computes all timing.
