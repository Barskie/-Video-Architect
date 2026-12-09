@AGENTS.md

## Claude-specific notes

- This repo ships a project MCP server in `.mcp.json`. Approve `video-architect` when Claude Code asks, and its
  tools (`analyze_script`, `analyze_video`, `edit_segments`, `export_blueprint`, …) become available. The stdio
  server can read local video files (`filePath`).
- The `video-architect` skill in `.claude/skills/` has the step-by-step editing workflow.
- "Make me a video": `make_video` (MCP) or `npm run va -- make <script|footage> -o video.mp4`. You get an MP4 path back.
  The stdio server reads local files, so pass paths directly (`filePath`, `video`, `media`).
- No MCP? Use the CLI (`npm run va -- help`). It does the same things.
- In claude.ai chat (or Claude Code via a claude.ai connector) the server is remote: use `create_upload_link` for the
  user's files and share `video.downloadUrl`.
- More image/video models: `broll_jobs` → generate with the Higgsfield / OpenArt / fal MCP tools if connected → `attach_media`
  the result URLs. Or `render_video` with `generateBroll` + `brollProvider`. Both spend the user's credits, so ask first.
- Claude can't watch video itself. Hand footage to Gemini with `analyze_video` / `npm run va -- video`, then
  reason over the structured result.
