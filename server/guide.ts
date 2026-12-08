import { EXPORT_FORMATS, EXPORT_FORMAT_INFO } from "../src/core";

export const APP_NAME = "Video Architect";
export const APP_VERSION = "2.1.0";

/** Agent-facing workflow guide; served as llms.txt and as an MCP resource. */
export function agentGuide(baseUrl: string): string {
  return `# ${APP_NAME}

> Turns a video script — or raw footage that Gemini watches (frames + audio) — into a frame-accurate production blueprint: 2-4s visual segments, a 3-5s hook, stock/meme search links, text-to-video prompts, audio cues, and NLE timelines (EDL, FCP7 XML, FCPXML, OTIO) plus captions and batch-generation manifests.

## Access
- MCP (Streamable HTTP): ${baseUrl}/mcp
- MCP (stdio): \`npx tsx server/mcp-stdio.ts\` from the repo
- REST API: ${baseUrl}/api/v1 — OpenAPI at ${baseUrl}/api/v1/openapi.json
- CLI (clone the repo): \`npm run va -- help\` — see AGENTS.md in the repo
- Auth: if the server sets API_TOKEN, send \`Authorization: Bearer <token>\` (a bare token or X-API-Key also works).
- Grok (xAI Responses API): tools: [{"type":"mcp","server_url":"${baseUrl}/mcp","server_label":"video_architect","authorization":"<token>"}]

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
7. **Review** — \`analyze_video\` task \`review_cut\` (optionally with \`blueprintId\`) scores the rendered edit and returns timestamped fixes. Task \`breakdown\` reverse-engineers a reference video to emulate.

Video tasks require GEMINI_API_KEY on the server — Gemini is the model that sees the video.

## Timing model
Durations come from narration length (wordsPerMinute), clamped to segmentMinSec, optionally scaled to targetDurationSec, then snapped to whole frames. LLM-provided timestamps are ignored. Set \`durationSec\` on a segment to lock it. Footage-based segments are timed by their source in/out points.
The hook is the opening hookMinSec–hookMaxSec (default 3-5s) and may span several quick cuts.

## Export formats
${EXPORT_FORMATS.map((f) => `- \`${f}\` — ${EXPORT_FORMAT_INFO[f].description}`).join("\n")}
`;
}
