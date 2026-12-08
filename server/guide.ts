import { EXPORT_FORMATS, EXPORT_FORMAT_INFO } from "../src/core";

export const APP_NAME = "Video Architect";
export const APP_VERSION = "2.0.0";

/** Agent-facing workflow guide; served as llms.txt and as an MCP resource. */
export function agentGuide(baseUrl: string): string {
  return `# ${APP_NAME}

> Turns a video script into a frame-accurate production blueprint: 2-4s visual segments, a hook, stock/meme search links, text-to-video prompts, audio cues, and NLE timelines (EDL, FCP7 XML, FCPXML, OTIO) plus captions and batch-generation manifests.

## Access
- MCP (Streamable HTTP): ${baseUrl}/mcp
- MCP (stdio): \`npx tsx server/mcp-stdio.ts\` from the repo
- REST API: ${baseUrl}/api/v1 — OpenAPI at ${baseUrl}/api/v1/openapi.json
- Auth: if the server sets API_TOKEN, send \`Authorization: Bearer <token>\`.

## Recommended agent workflow
1. **Plan** — either
   - \`analyze_script\` (server plans with Gemini; \`mode: "heuristic"\` works offline), or
   - \`create_blueprint_from_segments\` when you (the agent) already split the script — bring your own LLM; only \`segment\` text is required per item.
2. **Review** — read \`qa\` issues (HOOK_TOO_LONG, SEGMENT_TOO_LONG, SCRIPT_MISMATCH, PACE_TOO_FAST…) and fix them with \`edit_segments\` (update / insert / delete / move / split). Pass \`expectedRevision\` to avoid clobbering concurrent edits.
3. **Conform** — \`retime_blueprint\` to change fps, aspect ratio, pace, or fit a \`targetDurationSec\`. Segment ids are stable across edits.
4. **Generate** — \`export_blueprint\` with \`generation_jsonl\`: one text-to-video job per line. Save each result as its \`outputFile\` (\`<segmentId>.mp4\`).
5. **Assemble** — export \`otio\`, \`fcpxml\`, \`fcp7xml\` or \`edl\`. Clips point at the same \`<segmentId>.mp4\` placeholders, so generated media relinks automatically. Use \`mediaPathPrefix\` to point at a folder or CDN.
6. **Caption** — export \`srt\` / \`vtt\`.

## Timing model
Durations come from narration length (wordsPerMinute), clamped to segmentMinSec, optionally scaled to targetDurationSec, then snapped to whole frames. LLM-provided timestamps are ignored. Set \`durationSec\` on a segment to lock it.

## Export formats
${EXPORT_FORMATS.map((f) => `- \`${f}\` — ${EXPORT_FORMAT_INFO[f].description}`).join("\n")}
`;
}
