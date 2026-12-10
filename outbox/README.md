# Outbox

Results of `inbox/` jobs, one folder per job. `job.json` in each folder has the status (`done` or `error`) and any error message.
`video.mp4` is the rendered video (`render.json` describes it). Videos too big to commit are in the workflow run's `inbox-videos` artifact.
