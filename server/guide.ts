import { EXPORT_FORMATS, EXPORT_FORMAT_INFO } from "../src/core";

export const APP_NAME = "Video Architect";
export const APP_VERSION = "2.5.0";

/** Agent-facing workflow guide; served as llms.txt and as an MCP resource. */
export function agentGuide(baseUrl: string): string {
  return `# ${APP_NAME}

> Script or raw footage in, finished MP4 out. Plans 2-4s shots with a 3-5s hook (Gemini, or offline), lets Gemini WATCH footage (frames + audio) to cut a rough edit, voices the narration, fills B-roll (your clips, or Veo), burns in captions and renders with ffmpeg. Also exports NLE timelines (EDL, FCP7 XML, FCPXML, OTIO), captions and text-to-video manifests.

## Fastest path: get a video back
- MCP: \`make_video\` with \`script\` (narration) or \`video\` (raw footage) → returns a render job; when \`status\` is \`done\`, \`video.downloadUrl\` (and \`video.path\` on a local server) is the MP4. Poll \`get_render\` with \`waitSec\`.
- REST: \`POST ${baseUrl}/api/v1/videos/make\` {"script":"…","waitSec":120}
- CLI: \`npx -y github:Barskie/-Video-Architect make script.txt -o video.mp4\` (or \`make footage.mp4\`)

## Just need B-roll? (no plan or render; fits next to an edit you already have)
- \`find_clips\` {query} searches YouTube, Giphy, Pexels, Pixabay, Wikimedia and NASA → \`look_at_clip\` shows frames with their times → \`pull_clip\` downloads just the seconds you want (also from any https link).
- \`broll_for_script\` takes a script or a timed transcript (SRT, VTT, [00:12] lines). Best: choose the moments and search words yourself and pass \`moments\`.
- \`findBroll: true\` on render_video / make_video fills every empty shot with free-to-use clips.
- rights: free = use it, credit = name the author, check = someone else owns it (tell the user before they publish).
- On your own computer: \`make_edit_kit\` writes a folder (clips, voice, captions, credits, edit.json); change edit.json and call \`render_edit_kit\`.
- REST: POST ${baseUrl}/api/v1/clips/search, /clips/look (JPEG), /clips/pull, /broll. CLI: \`clips find|look|pull\`, \`broll\`, \`kit\`, \`render-kit\`.

## Access
- MCP (Streamable HTTP): ${baseUrl}/mcp
- MCP (stdio, on your computer — reads local files, renders locally): \`npx -y github:Barskie/-Video-Architect mcp\` (or \`npm run mcp\` in a clone)
- Claude Code plugin (tools + skill): \`/plugin install video-architect --marketplace Barskie/-Video-Architect\`. Codex: \`codex plugin marketplace add Barskie/-Video-Architect\`, then install from /plugins.
- REST API: ${baseUrl}/api/v1 — OpenAPI at ${baseUrl}/api/v1/openapi.json
- CLI (clone the repo): \`npm run va -- help\` — see AGENTS.md in the repo
- Auth: if the server sets API_TOKEN, send \`Authorization: Bearer <token>\` (a bare token or X-API-Key also works).
- Grok (xAI Responses API): tools: [{"type":"mcp","server_url":"${baseUrl}/mcp","server_label":"video_architect","authorization":"<token>"}]
- Chat apps (grok.com connectors, claude.ai custom connectors, which also reach Claude Code): add ${baseUrl}/mcp as a custom connector. If the server has an API_TOKEN and the app can't send headers, use ${baseUrl}/mcp/k/<token>.

## In a chat app (no files on the server)
- The user's files: \`create_upload_link\` → give the user the url → they upload from their phone/computer → \`get_upload\` returns the med_ ids. Or pass an https URL to \`add_media\`.
- Results: finished videos come back as \`video.downloadUrl\` — share that link.

## More image/video models
- Server-side: \`render_video\` / \`make_video\` with \`generateBroll: true\` and \`brollProvider\` = veo (GEMINI_API_KEY), fal (FAL_KEY), higgsfield (HF_API_KEY_ID + HF_API_KEY_SECRET) or openrouter (OPENROUTER_API_KEY); \`brollModel\` picks any model that provider hosts; \`brollKind: "image"\` makes stills instead of clips. \`get_capabilities\` lists what this server has configured. Generations cost money.
- Agent-side (your own MCP connectors, e.g. Higgsfield, OpenArt, fal): \`broll_jobs\` returns every shot that still needs a picture with its prompt, duration and aspect ratio → generate each with your tools → \`attach_media\` with the result URLs → \`render_video\`.
- Planning: with no key at all, YOU plan — send your shots to \`create_blueprint_from_segments\`. Server-side planning uses the first key set: GEMINI_API_KEY, ANTHROPIC_API_KEY (Claude), OPENAI_API_KEY, OPENROUTER_API_KEY (PLANNER picks one). Video watching still needs Gemini.

## Recommended agent workflow
1. **Plan** — one of
   - \`analyze_script\` (server plans with Gemini; \`mode: "heuristic"\` works offline),
   - \`analyze_video\` task \`plan_edit\` — Gemini WATCHES raw footage (YouTube/https URL or upload), drops dead air and bad takes, and returns a rough cut with source in/out points,
   - \`create_blueprint_from_segments\` when you (the agent) already split the script — bring your own LLM; only \`segment\` text is required per item.
2. **Review** — read \`qa\` issues (HOOK_TOO_LONG, SEGMENT_TOO_LONG, SCRIPT_MISMATCH, PACE_TOO_FAST…) and fix them with \`edit_segments\` (update / insert / delete / move / split). Pass \`expectedRevision\` to avoid clobbering concurrent edits.
3. **Conform** — \`retime_blueprint\` to change fps, aspect ratio, pace, or fit a \`targetDurationSec\`. Segment ids are stable across edits.
4. **Generate** — \`export_blueprint\` with \`generation_jsonl\`: one text-to-video job per line. Save each result as its \`outputFile\` (\`<segmentId>.mp4\`).
5. **Assemble** — export \`otio\`, \`fcpxml\`, \`fcp7xml\` or \`edl\`. Clips point at the same \`<segmentId>.mp4\` placeholders, so generated media relinks automatically. Use \`mediaPathPrefix\` to point at a folder or CDN.
6. **Caption** — export \`srt\` / \`vtt\`.
7. **Render** — \`render_video\`: each shot uses its attached media (\`edit_segments\` patch \`{"media": "med_…"}\` after \`add_media\`), else the A-roll footage, else a captioned card. Narration is voiced (Gemini TTS, or the computer's built-in voice) and shots are re-timed to the voice. \`generateBroll: true\` fills empty shots with generated clips (Veo, fal, Higgsfield or OpenRouter; paid). Returns a job: poll \`get_render\`.
8. **Review** — \`analyze_video\` task \`review_cut\` (optionally with \`blueprintId\`) scores the rendered edit and returns timestamped fixes. Task \`breakdown\` reverse-engineers a reference video to emulate.

## Media
- \`add_media\`: \`filePath\` (local stdio server only), \`url\` (https), or \`base64\` + \`name\` → \`med_…\` id. REST: \`POST /api/v1/media?name=clip.mp4\` with the raw file as the body.
- Use ids as B-roll (\`segment.media\`), as A-roll (\`sourceMedia\` / \`make_video.video\` / \`analyze_video.mediaId\`) or as \`music\`.
- YouTube links work for Gemini to watch, but the renderer needs the actual file: upload your own copy for rough cuts.

## Requirements
- No key is required: an AI agent can plan the shots itself (\`create_blueprint_from_segments\`). Keys are saved by the user with \`npx -y github:Barskie/-Video-Architect setup\` (hidden input, ~/.video-architect/.env).
- PEXELS_API_KEY, PIXABAY_API_KEY, GIPHY_API_KEY (all free): more clip sources. YouTube and other sites need yt-dlp (\`install-ytdlp\`).
- GEMINI_API_KEY: video watching, Gemini voiceover, Veo B-roll, planning. ANTHROPIC_API_KEY / OPENAI_API_KEY / OPENROUTER_API_KEY: server-side planning. FAL_KEY, HF_API_KEY_ID/HF_API_KEY_SECRET: more image/video models.
- Without a Gemini key: offline planning, your own segments, rendering with captions (+ the computer's voice if it has one).
- ffmpeg: rendering (\`doctor\` CLI command checks the install).

## Timing model
Durations come from narration length (wordsPerMinute), clamped to segmentMinSec, optionally scaled to targetDurationSec, then snapped to whole frames. LLM-provided timestamps are ignored. Set \`durationSec\` on a segment to lock it. Footage-based segments are timed by their source in/out points.
The hook is the opening hookMinSec–hookMaxSec (default 3-5s) and may span several quick cuts.

## Export formats
${EXPORT_FORMATS.map((f) => `- \`${f}\` — ${EXPORT_FORMAT_INFO[f].description}`).join("\n")}
`;
}
