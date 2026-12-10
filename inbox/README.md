# Inbox

Drop jobs here and push. The **Video Architect inbox** GitHub Action writes results to `outbox/<file-name>/`.
This README is ignored by the processor.

- `my-video.txt` or `.md`: a script. You get a plan, timelines and a rendered `video.mp4`.
- `my-footage.mp4` / `.mov`: raw footage (keep it small). Gemini cuts it down and it is rendered.
- `my-job.json`: a job spec. Examples are in `../examples/jobs/`. Add `"render": false` to skip the video.

Run it locally with `npm run inbox`. AGENTS.md has the full format.
