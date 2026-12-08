<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://github.com/user-attachments/assets/0aa67016-6eaf-458a-adb2-6e31a0763ed6" />
</div>

# Video Architect

Turns a video script, or raw footage that **Gemini watches**, into a **frame-accurate production blueprint**: tight 2–4 s visual segments, a 3–5 s hook, stock and meme search links, text-to-video prompts, audio cues, and ready-to-import timelines. People can use the web UI. **AI agents** (Claude, Grok, …) can use the same features over **MCP**, **REST**, a **CLI**, or just **git**.

```
script ─────────┐
                ├─▶ blueprint ─▶ QA + edit ─▶ generate B-roll ─▶ assemble in NLE ─▶ render ─▶ Gemini review_cut ─┐
raw footage ────┘   (Gemini      (3-5s hook)   (generation_jsonl)  (otio/fcpxml/xml/edl)                          │
 (Gemini watches)    plan_edit)        ▲                                                                          │
                                       └──────────────────────────── timestamped fixes ◀──────────────────────────┘
```

## Why Gemini

Gemini is the only model in this pipeline that **watches video**: it samples the frames and hears the audio,
so it can pick the best take, spot dead air and jump-cut jank, read on-screen text, and judge whether the hook lands.
That is why `GEMINI_API_KEY` is needed for any AI planning and for all video features. Without the key, the app
can still plan scripts heuristically and accept segments your own agent wrote, but nothing can watch the video.

| Video task | What Gemini does | Output |
|---|---|---|
| `plan_edit` | Watches raw footage / A-roll, drops dead air, false starts and repeated takes, may move the strongest line up as a cold open | Rough-cut blueprint with **source in/out points**. Timelines get an A-roll track cut from your source file, with B-roll placeholders above it only where a cut-away helps |
| `review_cut` | Watches your edited video (optionally compared with its blueprint) | Overall and hook scores, average shot length, **timestamped issues with fixes** |
| `breakdown` | Watches a reference / viral video | Shot-by-shot table, hook technique, style notes, replication tips |

Sources can be a YouTube link, a public https video URL, a file upload (UI/REST), or a local file (CLI / stdio MCP).
`sampleFps` (default 1) trades tokens for tighter cut points.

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

## Let Claude or Grok use this repo on their own

| Agent setup | How it uses Video Architect |
|---|---|
| **Claude Code** opened in this repo | `CLAUDE.md` + `AGENTS.md` explain the workflow. `.mcp.json` auto-registers the MCP server (approve it once), and the `video-architect` skill in `.claude/skills/` walks Claude through plan → QA → export → review |
| **Any coding agent with a shell** (Grok Build, Codex, Cursor…) | Point it at `AGENTS.md` and it uses the CLI: `npm run va -- help`. Every command prints JSON |
| **Grok via the xAI API** | Remote MCP. Deploy the server publicly, then add the tool below |
| **A bot that can only push to git** | Commit a script or job to `inbox/`. The *Video Architect inbox* GitHub Action writes the results to `outbox/<job>/` and commits them back |

**Grok (xAI Responses API)**. The server must be reachable from the internet:
```python
from openai import OpenAI
client = OpenAI(api_key=XAI_API_KEY, base_url="https://api.x.ai/v1")
client.responses.create(
    model="grok-4.7",  # use a current Grok model
    input="Watch https://youtu.be/... and plan a 45s TikTok rough cut, then give me the OTIO timeline.",
    tools=[{"type": "mcp", "server_url": "https://your-host/mcp",
            "server_label": "video_architect", "authorization": "<API_TOKEN>"}],
)
```

**Git inbox setup**: add `GEMINI_API_KEY` under *Settings → Secrets and variables → Actions*. Job formats are in
`AGENTS.md` and `examples/jobs/`. Run it locally with `npm run inbox`.

### CLI
```bash
npm run va -- analyze script.txt --platform tiktok
npm run va -- video "https://youtu.be/ID" --task plan_edit -o out/rough-cut
npm run va -- video ./final.mp4 --task review_cut --blueprint bp_xxx
npm run va -- export bp_xxx all -o exports/my-short
```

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
| `analyze_video` | Gemini watches a video: `plan_edit`, `review_cut`, `breakdown` |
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

- **3–5 s hook window.** The hook is the opening `hookMinSec`–`hookMaxSec` (default 3–5 s). It can be one shot or several fast cuts, and every segment inside it is marked `isHook`. `HOOK_TOO_LONG` fires if the hook runs past `hookMaxSec`.
- **A-roll + B-roll timelines.** Blueprints planned from footage keep each segment's source in/out. OTIO, FCP7 XML and FCPXML get an A-roll video track and audio track cut from the source file, with B-roll placeholders above them. The EDL becomes the A-roll rough cut.
- **Frame-accurate timing.** Durations come from narration length (`wordsPerMinute`), clamped to the segment bounds, optionally fitted to `targetDurationSec`, then snapped to whole frames. The server ignores timestamps the LLM writes. Supported rates: 23.976, 24, 25, 29.97, 30, 50, 59.94 and 60 fps (NTSC handled exactly).
- **Stable segment IDs and revisions.** Edits keep IDs, so agents and the NLE stay in sync. `expectedRevision` blocks lost updates when several agents edit the same blueprint.
- **Auto-relink.** Timeline exports point at `<segmentId>.mp4` placeholders, and `generation_jsonl` names each job's `outputFile` the same way. Generate the clips, drop them in a folder (`mediaPathPrefix`), and the timeline relinks.
- **QA checks.** `HOOK_TOO_LONG`, `SEGMENT_TOO_LONG`, `SCRIPT_MISMATCH` (the LLM dropped lines), `PACE_TOO_FAST`, `REPEATED_VISUAL`, `AI_FALLBACK`, `CUT_FROM_SOURCE` (what Gemini removed from footage).
- **Resilient planning.** Gemini calls retry with backoff, have a timeout, and are validated against a schema. In `auto` mode a failed AI call falls back to the deterministic planner.
- **Safe output.** XML is escaped, CSV is hardened against formula injection, EDL text is reduced to ASCII, and search links are built from the queries instead of trusting LLM-written URLs.

### Export formats
`json` · `edl` (CMX3600) · `fcp7xml` (Premiere / Resolve) · `fcpxml` 1.10 (Final Cut / Resolve) · `otio` (OpenTimelineIO) · `srt` · `vtt` · `csv` · `markdown` · `generation_jsonl`

## Security

- `GEMINI_API_KEY` is read only by the server and is **not** bundled into the browser (v1 shipped it to the client).
- Set `API_TOKEN` before exposing the app publicly. `/api/*` and `/mcp` then require `Authorization: Bearer …`. Discovery docs stay public.
- Per-IP rate limits apply to all calls (`RATE_LIMIT_PER_MINUTE`) and, more tightly, to AI and video calls (`AI_RATE_LIMIT_PER_MINUTE`).
- Video URLs must be https. The server refuses private or internal addresses (checked on every redirect) and caps download size (`MAX_VIDEO_MB`). Local `filePath` inputs work only in the CLI and stdio MCP, never over HTTP.

## Development

```bash
npm test        # vitest: core timing/exporters, service, REST, MCP (in-memory + HTTP)
npm run lint    # tsc --noEmit
npm run mcp     # stdio MCP server
npm run va -- help   # CLI
npm run inbox   # process inbox/ → outbox/
```

Layout: `src/core/` holds the shared, framework-free model, timing and exporters (used by the UI, API, MCP and CLI). `server/` holds Express, MCP, Gemini (`gemini.ts`, `video.ts`), the CLI, the inbox processor and the store. `src/App.tsx` is the UI.
