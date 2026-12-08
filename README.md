<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://github.com/user-attachments/assets/0aa67016-6eaf-458a-adb2-6e31a0763ed6" />
</div>

# Video Architect

Turns a video script into a **frame-accurate production blueprint**: tight 2–4 s visual segments, a hook, stock and meme search links, text-to-video prompts, audio cues, and ready-to-import timelines. People can use the web UI; **AI agents** can use the same features over **MCP** or a **REST API**.

```
script ──▶ plan (Gemini | heuristic | your own LLM) ──▶ QA + edit ──▶ generate clips ──▶ assemble in NLE
                                                     │              (generation_jsonl)   (otio / fcpxml / xml / edl)
                                                     └──▶ captions (srt / vtt), shot list (csv / md)
```

## Run locally

**Prerequisites:** Node.js 20+

```bash
npm install
cp .env.example .env.local   # add GEMINI_API_KEY (optional — offline heuristic mode works without it)
npm run dev                  # UI + API + MCP on http://localhost:3000
```

Production: `npm run build && npm start`.

| Endpoint | What |
|---|---|
| `/` | Web UI |
| `/mcp` | MCP server, Streamable HTTP (stateless) |
| `/api/v1` | REST API — spec at `/api/v1/openapi.json` |
| `/llms.txt` | Agent workflow guide |
| `/.well-known/mcp.json` | MCP server card for discovery |
| `/health` | Health + planner status |

## Connect an AI agent

**Claude Code**
```bash
claude mcp add --transport http video-architect http://localhost:3000/mcp
# with auth: --header "Authorization: Bearer $API_TOKEN"
```

**Claude Desktop / Cursor / any stdio client** (no server needed):
```json
{
  "mcpServers": {
    "video-architect": {
      "command": "npx",
      "args": ["tsx", "/absolute/path/to/-Video-Architect/server/mcp-stdio.ts"],
      "env": { "GEMINI_API_KEY": "..." }
    }
  }
}
```

**Remote HTTP clients**
```json
{ "mcpServers": { "video-architect": { "type": "http", "url": "https://your-host/mcp",
  "headers": { "Authorization": "Bearer <API_TOKEN>" } } } }
```

### MCP tools

| Tool | Purpose |
|---|---|
| `get_capabilities` | Planner status, default settings, export formats |
| `analyze_script` | Script → timed blueprint (`mode`: auto / ai / heuristic) |
| `create_blueprint_from_segments` | Bring-your-own-LLM: submit segments, server does timing, defaults, links, QA |
| `import_blueprint` | Import v2 JSON or legacy v1 blueprints |
| `get_blueprint` / `list_blueprints` | Read (`view: summary` keeps context small) |
| `edit_segments` | Atomic batch of update / insert / delete / move / split, with `expectedRevision` |
| `retime_blueprint` | Conform to new fps, aspect, pace, `targetDurationSec`, model |
| `export_blueprint` | Any export format, returned as an embedded resource |
| `delete_blueprint` | Remove |

Resources are `video-architect://guide`, `blueprint://{id}` and `blueprint://{id}/export/{format}`. The prompt is `produce_video_blueprint`.

### REST quick start
```bash
curl -X POST localhost:3000/api/v1/blueprints/analyze -H 'content-type: application/json' \
  -d '{"script":"Stop scrolling. This changes everything.","settings":{"platform":"tiktok","fps":29.97}}'
curl localhost:3000/api/v1/blueprints/<id>/export/otio
```

## Built for AI video-editing workflows

- **Frame-accurate timing.** Durations come from narration length (`wordsPerMinute`), clamped to the segment bounds, optionally fitted to `targetDurationSec`, then snapped to whole frames. The server ignores timestamps the LLM writes. Supported rates: 23.976, 24, 25, 29.97, 30, 50, 59.94 and 60 fps (NTSC handled exactly).
- **Stable segment IDs and revisions.** Edits keep IDs, so agents and the NLE stay in sync. `expectedRevision` blocks lost updates when several agents edit the same blueprint.
- **Auto-relink.** Timeline exports point at `<segmentId>.mp4` placeholders, and `generation_jsonl` names each job's `outputFile` the same way. Generate the clips, drop them in a folder (`mediaPathPrefix`), and the timeline relinks.
- **QA checks.** `HOOK_TOO_LONG`, `SEGMENT_TOO_LONG`, `SCRIPT_MISMATCH` (the LLM dropped lines), `PACE_TOO_FAST`, `REPEATED_VISUAL`, `AI_FALLBACK`.
- **Resilient planning.** Gemini calls retry with backoff, have a timeout, and are validated against a schema. In `auto` mode a failed AI call falls back to the deterministic planner.
- **Safe output.** XML is escaped, CSV is hardened against formula injection, EDL text is reduced to ASCII, and search links are built from the queries instead of trusting LLM-written URLs.

### Export formats
`json` · `edl` (CMX3600) · `fcp7xml` (Premiere / Resolve) · `fcpxml` 1.10 (Final Cut / Resolve) · `otio` (OpenTimelineIO) · `srt` · `vtt` · `csv` · `markdown` · `generation_jsonl`

## Security

- `GEMINI_API_KEY` is read only by the server and is **not** bundled into the browser (v1 shipped it to the client).
- Set `API_TOKEN` before exposing the app publicly. `/api/*` and `/mcp` then require `Authorization: Bearer …`. Discovery docs stay public.
- Per-IP rate limits apply to all calls (`RATE_LIMIT_PER_MINUTE`) and, more tightly, to AI calls (`AI_RATE_LIMIT_PER_MINUTE`).

## Development

```bash
npm test        # vitest: core timing/exporters, service, REST, MCP (in-memory + HTTP)
npm run lint    # tsc --noEmit
npm run mcp     # stdio MCP server
```

Layout: `src/core/` holds the shared, framework-free model, timing and exporters (used by the UI, API and MCP). `server/` holds Express, the MCP server, Gemini and the store. `src/App.tsx` is the UI.
