@AGENTS.md

## Claude-specific notes

- This repo ships a project MCP server in `.mcp.json`. Approve `video-architect` when Claude Code asks, and its
  tools (`analyze_script`, `analyze_video`, `edit_segments`, `export_blueprint`, …) become available. The stdio
  server can read local video files (`filePath`).
- The `video-architect` skill in `.claude/skills/` has the step-by-step editing workflow.
- "Make me a video": `make_video` (MCP) or `npm run va -- make <script|footage> -o video.mp4`. You get an MP4 path back.
  The stdio server reads local files, so pass paths directly (`filePath`, `video`, `media`).
- No MCP? Use the CLI (`npm run va -- help`). It does the same things.
- No AI key? You plan: write the shots and send them with `create_blueprint_from_segments` (CLI: `from-segments`).
- Keys are the user's to save: `npx -y github:Barskie/-Video-Architect setup` (hidden input). Never ask for a key in chat.
- Outside this repo, the plugin installs everything: `/plugin install video-architect --marketplace Barskie/-Video-Architect`.
- In claude.ai chat (or Claude Code via a claude.ai connector) the server is remote: use `create_upload_link` for the
  user's files and share `video.downloadUrl`.
- More image/video models: `broll_jobs` → generate with the Higgsfield / OpenArt / fal MCP tools if connected → `attach_media`
  the result URLs. Or `render_video` with `generateBroll` + `brollProvider`. Both spend the user's credits, so ask first.
- B-roll: `find_clips` → `look_at_clip` (you can see the frames) → `pull_clip`. For a script or SRT, `broll_for_script`
  with `moments` you chose. To edit in a folder: `make_edit_kit`, change `edit.json`, `render_edit_kit`.
- Claude can't watch video itself, but `look_at_clip` shows timed frames of any clip or render. Hand footage to Gemini with `analyze_video` / `npm run va -- video`, then
  reason over the structured result.
