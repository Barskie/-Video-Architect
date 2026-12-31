<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://github.com/user-attachments/assets/0aa67016-6eaf-458a-adb2-6e31a0763ed6" />
</div>

# Video Architect

**A B-roll finder and video editor for your AI agent.** Give Claude Code, Codex or Grok Bot a script, a transcript or
just an idea for a shot, and it finds real clips on YouTube, Giphy, Pexels, Pixabay, Wikimedia and NASA, looks at the
frames, and pulls the exact seconds you need into your project. It fits into an editing workflow you already have.

**It also makes the whole video.** Script or raw footage in, finished MP4 out: Video Architect plans tight 2–4 s shots with a 3–5 s hook, lets
**Gemini watch your footage** to cut a rough edit, voices the narration, drops in your B-roll (or generates it with
Veo), burns in captions and renders the video with ffmpeg. It also exports timelines for Premiere, Resolve,
Final Cut and OpenTimelineIO if you want to finish the edit by hand.

People use the web UI. **AI agents** (Grok Bot, Claude Code, Claude Desktop, OpenClaw, Codex, Cursor…) use the same
features over **MCP**, a **CLI**, **REST**, or just **git**.

```
script ──────────┐                                  your clips / images ─┐
                 ├─▶ plan shots ─▶ QA + edit ─▶ voiceover ─▶ B-roll ──────┴─▶ render MP4 ─▶ Gemini review_cut
raw footage ─────┘   (3-5s hook)                (Gemini TTS   (Veo, optional)   (ffmpeg,        (timestamped fixes)
(Gemini watches)                                 or built-in)                   captions)
                                                         └─▶ or export OTIO / FCPXML / XML / EDL for your editor
```

## Tell your AI to make a video

Once an agent can reach this repo (setup below), plain requests work:

> *"Find B-roll for this transcript and save the clips in ./broll with the times they go in."*
>
> *"Find me a shocked reaction GIF and three shots of a crowded subway."*
>
> *"Use github.com/Barskie/-Video-Architect to turn `script.txt` into a 9:16 TikTok and give me the MP4."*
>
> *"Cut `~/Movies/raw-interview.mov` down to a 45-second short with captions."*
>
> *"Make a video from this script, generate the B-roll with Veo, and send me the download link."*
>
> *(to your Grok Bot)* *"Make a 30s reel from this script. Generate the B-roll with Higgsfield, then give me the link."*

Behind the scenes that is one command:

```bash
npx -y github:Barskie/-Video-Architect make script.txt -o video.mp4 --platform tiktok
npx -y github:Barskie/-Video-Architect make raw-interview.mov -o cut.mp4 --instructions "under 45s"
```

Or one MCP call: `make_video {script | video}` → `video.path` / `video.downloadUrl`.

## Find B-roll

Works by itself: no script, plan or render required.

| Ask for | Tool | Command line |
|---|---|---|
| Clips for one idea | `find_clips` | `clips find "crowded subway platform"` |
| See what's in a clip (frames with their times) | `look_at_clip` | `clips look youtube:ID -o frames.jpg` |
| Just the seconds you want | `pull_clip` | `clips pull youtube:ID --start 42 --duration 4 -o ./broll` |
| Clips for a whole script or transcript | `broll_for_script` | `broll transcript.srt -o ./broll` |
| Fill every empty shot, then render | `findBroll: true` | `make script.txt -o video.mp4 --find-broll` |

Transcripts can be SRT, VTT or `[00:12] text` lines. Their times are kept: the folder gets the clips, `broll.json` (when
each one goes in) and `credits.md`, ready to lay over a video that's already cut. `pull_clip` also takes any https link,
including Vimeo, TikTok, X and archive.org pages.

| Source | Good for | Needs |
|---|---|---|
| Wikimedia Commons, NASA | places, history, science, space | nothing |
| Pexels, Pixabay | clean stock footage | free keys: `PEXELS_API_KEY`, `PIXABAY_API_KEY` |
| Giphy | memes, reactions | free key: `GIPHY_API_KEY` |
| YouTube and other sites | real events, people, movie and viral moments | [yt-dlp](https://github.com/yt-dlp/yt-dlp): run `install-ytdlp` once |

**Whose clip is it?** Every result is marked `free` (use it), `credit` (Creative Commons: name the author) or `check`
(someone else owns it, like most YouTube and Giphy clips). Downloading from YouTube can break its terms of service, and
using someone's clip needs permission or a legal exception such as fair use. That's your call; `credits.md` lists them.
Automatic filling only uses `free` and `credit` clips unless you ask for any. YouTube often blocks cloud servers, so
pull from it on your own computer.

## Edit kit: a folder your AI edits in

```bash
npx -y github:Barskie/-Video-Architect kit script.txt -o ./edits/my-video --platform tiktok --find-broll
npx -y github:Barskie/-Video-Architect render-kit ./edits/my-video -o final.mp4      # after changing edit.json
```
(MCP: `make_edit_kit`, `render_edit_kit`.) The folder has one ready clip per shot, the originals, narration audio,
captions, credits, `preview.mp4` and `edit.json`, a timeline any agent can read and change. Use it with this app, ffmpeg,
Remotion, HyperFrames or your own tools.

## What you need

| | Needed for | Without it |
|---|---|---|
| **Node.js 20+** | everything | — |
| **ffmpeg** | rendering MP4s | planning and timeline exports still work. `npm install` tries to fetch one automatically; otherwise `brew install ffmpeg` · `sudo apt install ffmpeg` · `winget install ffmpeg` |
| **An AI to plan the shots** | a good shot plan | offline planning. **No key needed when Claude, Codex or Grok Bot is the one using it**: the agent plans the shots itself (`create_blueprint_from_segments`) |
| `GEMINI_API_KEY` *(optional)* | **watching video** (cutting footage, reviewing edits), AI voiceover, Veo B-roll | captions, title cards, and the computer's own voice (macOS `say`, Windows SAPI, Linux `espeak-ng`) |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `OPENROUTER_API_KEY` *(optional)* | the server plans scripts itself (Claude, GPT, or any OpenRouter model) | the agent or Gemini plans instead |
| `PEXELS_API_KEY`, `PIXABAY_API_KEY`, `GIPHY_API_KEY` *(free)* | stock clips and memes for B-roll | Wikimedia and NASA clips |
| `FAL_KEY`, `HF_API_KEY_ID` + `HF_API_KEY_SECRET` *(optional)* | more image/video models for B-roll, see [More models](#more-image-and-video-models) | — |

**Save keys** with `npx -y github:Barskie/-Video-Architect setup`. It asks for each one with hidden typing and saves
them to `~/.video-architect/.env` (only you can read it). Every way of running Video Architect on that computer reads
that file: the Claude Code and Codex plugins, the CLI and the server. Never paste keys into a chat.
Check an install with `npx -y github:Barskie/-Video-Architect doctor`.

## Why Gemini

Gemini is the model in this pipeline that **watches video**: it samples the frames and hears the audio, so it can
pick the best take, spot dead air and jump-cut jank, read on-screen text, and judge whether the hook lands.

| Video task | What Gemini does | Output |
|---|---|---|
| `plan_edit` | Watches raw footage / A-roll, drops dead air, false starts and repeated takes, may move the strongest line up as a cold open | Rough-cut blueprint with **source in/out points**, rendered from your footage or exported as an A-roll timeline |
| `review_cut` | Watches your edited video (optionally against its blueprint) | Overall and hook scores, average shot length, **timestamped issues with fixes** |
| `breakdown` | Watches a reference / viral video | Shot-by-shot table, hook technique, style notes, replication tips |

Sources can be a YouTube link, a public https URL, an upload, or a local file. YouTube works for watching, but the
renderer needs the actual file, so upload your own copy to render a rough cut.

## Connect your agent

### Grok Bot
Grok Bot's Bots have their own cloud computer, so Video Architect runs **inside the Bot**: no server, your chat
attachments are local files, and the finished MP4 comes back in the conversation. Send your Bot:

> Set up Video Architect: run `npx -y github:Barskie/-Video-Architect doctor` in your terminal, add an MCP server by
> command named `video-architect` (command `npx`, arguments `-y github:Barskie/-Video-Architect mcp`), ask me for
> the free `PEXELS_API_KEY`, `PIXABAY_API_KEY` and `GIPHY_API_KEY` (and `GEMINI_API_KEY`) with the secure secret card, and save
> https://github.com/Barskie/-Video-Architect/blob/main/plugins/video-architect/skills/video-architect/SKILL.md
> as a skill called "Video Architect".

Then *"turn this script into a TikTok"* or *(attach footage)* *"cut this to a 40 s reel"*. The Bot can make B-roll
with its own image/video creation, Higgsfield or OpenArt and attach it. Details and the plugin package:
[`plugins/video-architect/`](plugins/video-architect/README.md).

### Claude chat and Claude Code (remote connector)
Chat apps reach tools through a **remote MCP connector**, which is a public URL. Run the server somewhere public
([Deploy](#deploy)), or tunnel your own computer, and always set `API_TOKEN`:
```bash
API_TOKEN=pick-a-long-secret npm run dev                 # or: npx -y github:Barskie/-Video-Architect serve
cloudflared tunnel --url http://localhost:3000            # prints https://<random>.trycloudflare.com
```
Your connector URL is then `https://<host>/mcp/k/<API_TOKEN>`. The token sits in the path because chat apps can't
always send headers; keep that URL private. The web UI's **Agent access** panel shows it with a copy button.

- **Claude (claude.ai, desktop and mobile apps):** *Settings → Connectors → Add custom connector*, paste the URL.
  Connectors you add on claude.ai also show up in **Claude Code** when you're signed in with the same account. Or add
  it to Claude Code directly:
  `claude mcp add --transport http video-architect https://<host>/mcp --header "Authorization: Bearer <API_TOKEN>"`
- **Grok Bot**, if you'd rather run one shared server than run it on the Bot's computer: *Connect apps → Add a custom connector*, Type **Remote HTTPS**, the same URL.
- **Your files:** a remote server can't see your phone or computer, so ask the bot for an upload link
  (*"give me an upload link for my footage"*). It calls `create_upload_link`; you open the page, drop the files in,
  and the bot picks them up with `get_upload`. Finished videos come back as a `downloadUrl`.

### Claude Code
Install the plugin (the MCP tools plus the skill that tells Claude how to use them), in any project:
```text
/plugin install video-architect --marketplace Barskie/-Video-Architect
```
Or from your shell: `claude plugin marketplace add Barskie/-Video-Architect && claude plugin install video-architect@video-architect`.
Inside a clone of this repo it's already wired up (`CLAUDE.md`, the skill and `.mcp.json`; approve the server once).
Only the tools, no skill: `claude mcp add video-architect -- npx -y github:Barskie/-Video-Architect mcp`.

Keys (optional): type `! npx -y github:Barskie/-Video-Architect setup` in Claude Code, or run it in a terminal.
Then ask *"Make a 30-second TikTok from script.txt"* or *"Cut ~/Movies/interview.mov to a 45 s reel"*.

### Codex
Add the plugin marketplace, then install **Video Architect** from `/plugins` in Codex:
```bash
codex plugin marketplace add Barskie/-Video-Architect
```
Or only the tools: `codex mcp add video-architect -- npx -y github:Barskie/-Video-Architect mcp`. In a clone of this
repo, Codex also reads `AGENTS.md`. Save keys with `npx -y github:Barskie/-Video-Architect setup` in a terminal; Codex
doesn't pass your shell's API keys to MCP servers, so the keys file is the way to give it any. Codex gives servers little
time by default; run `doctor` once first (it installs everything), and if pulls get cut off, raise the limits in
`~/.codex/config.toml`:
```toml
[mcp_servers.video-architect]
startup_timeout_sec = 120
tool_timeout_sec = 300
```

### Claude Desktop, Cursor and other MCP apps on your computer
The local (stdio) server reads files on your computer and renders there, so nothing needs uploading:
```json
{
  "mcpServers": {
    "video-architect": {
      "command": "npx",
      "args": ["-y", "github:Barskie/-Video-Architect", "mcp"],
      "env": { "GEMINI_API_KEY": "your-key" }
    }
  }
}
```
Claude Desktop: *Settings → Developer → Edit Config* (`claude_desktop_config.json`), then restart it.

### OpenClaw
Add the same stdio server under `mcp.servers` in `~/.openclaw/openclaw.json`, or copy
`.claude/skills/video-architect/` into your OpenClaw skills folder so it drives the CLI. The
[OpenClaw docs](https://docs.openclaw.ai) say where your version keeps MCP servers and skills.

### Grok in a terminal, or through the xAI API
- **Grok Build or another terminal agent:** point it at `AGENTS.md`. It uses the CLI (`npx -y github:Barskie/-Video-Architect …`), or the stdio MCP config above if the client supports MCP.
- **Grok via the xAI API:** remote MCP. Deploy the server publicly with `API_TOKEN` set, then:
```python
from openai import OpenAI
client = OpenAI(api_key=XAI_API_KEY, base_url="https://api.x.ai/v1")
client.responses.create(
    model="grok-4.7",  # use a current Grok model
    input="Make a 30s vertical video from this script and give me the download link: ...",
    tools=[{"type": "mcp", "server_url": "https://your-host/mcp",
            "server_label": "video_architect", "authorization": "<API_TOKEN>"}],
)
```
A remote server can't see files on your computer. Upload them first (`POST /api/v1/media`, or `add_media` with a
URL); finished videos come back as a `downloadUrl`.

### Any agent with a shell (Claw-style agents, CI)
Point it at `AGENTS.md`. Every CLI command prints JSON:
```bash
npx -y github:Barskie/-Video-Architect help
```

### Bots that can only push to git
Commit a script (`inbox/my-video.txt`) or a JSON job to `inbox/`. The *Video Architect inbox* GitHub Action plans
it, **renders `video.mp4`**, and commits everything to `outbox/<job>/` (videos too big to commit go to the run's
artifacts instead). Add `GEMINI_API_KEY` under *Settings → Secrets and variables → Actions* for AI and voice.
Job formats are in `AGENTS.md` and `examples/jobs/`.

## Run the web app

```bash
npm install
cp .env.example .env.local   # add GEMINI_API_KEY (optional)
npm run dev                  # UI + API + MCP on http://localhost:3000
```

Write or paste a script (or have Gemini watch footage), fix the plan, attach your own clips or images to shots with
the 📎 button, and press **Render MP4**. The video plays in the page and downloads.

Production: `npm run build && npm start`. Without cloning: `npx -y github:Barskie/-Video-Architect serve`.

### Deploy
The `Dockerfile` runs everything (ffmpeg included) on port 8080 and keeps data in `/data`:
```bash
docker build -t video-architect .
docker run -p 8080:8080 -v va-data:/data \
  -e API_TOKEN=pick-a-long-secret -e APP_URL=https://your-host -e GEMINI_API_KEY=… video-architect
```
It works on any container host (Fly.io, Railway, Render, Cloud Run, a VPS). Give it a persistent disk for `/data`,
or blueprints and videos disappear on restart.

| Endpoint | What |
|---|---|
| `/` | Web UI |
| `/mcp` | MCP server, Streamable HTTP (stateless) |
| `/mcp/k/<token>` | Same, token in the URL, for chat connectors |
| `/upload/<id>` | Upload page from `create_upload_link` (expires, no token needed) |
| `/api/v1` | REST API (spec at `/api/v1/openapi.json`) |
| `/renders/<id>.mp4` | Finished videos (unguessable links, no token needed) |
| `/llms.txt` | Agent workflow guide |
| `/.well-known/mcp.json` | MCP server card for discovery |
| `/health` | Health, AI and renderer status |

## How rendering works

Each shot gets:
- **Picture:** its attached media (your clip, an image, or a Veo clip), else `<segmentId>.mp4` from a B-roll folder, else the A-roll footage at its source in/out, else a captioned title card. Missing B-roll never blocks you; you always get a watchable cut.
- **Sound:** the footage's own audio for A-roll shots, otherwise the voiceover. When a voice is used, shots are **re-timed to the real voice length** so picture and narration stay in sync.
- **Text:** burned-in captions plus the shot's on-screen text (bundled Inter font, OFL).

Options:
- `voiceover auto|gemini|system|none`, `voice` (e.g. Gemini `Kore`, `Puck`), `voiceStyle`
- `captions`, `titles`, `quality draft|standard|high` (540p fast preview or 1080p)
- `generateBroll` + `maxGeneratedClips`, with `brollProvider` (`veo`, `fal`, `higgsfield`, `openrouter`), `brollModel` and `brollKind` (`video` or `image`). Providers bill per generation.
- `music` + `musicVolume`, `sourceMedia` (footage)
- locally only: `brollDir`, `outputPath`

Frame counts match the blueprint exactly.

## More image and video models

Video Architect plans the edit; any image or video model can fill the shots. There are two ways.

**1. The server generates them.** Add a provider key and render with `generateBroll`:

| Provider | Keys | Default models (override with `brollModel` or the env vars in `.env.example`) |
|---|---|---|
| Google Veo | `GEMINI_API_KEY` | Veo 3.1 Fast |
| [fal.ai](https://fal.ai/models) | `FAL_KEY` | `fal-ai/veo3.1/fast` (video), `fal-ai/nano-banana-2` (image); any fal model id works, e.g. Kling, Seedance, Flux |
| [Higgsfield API](https://cloud.higgsfield.ai) | `HF_API_KEY_ID` + `HF_API_KEY_SECRET` | `kling-video/v3.0/pro/text-to-video`, `higgsfield-ai/soul/v2/standard` |
| [OpenRouter](https://openrouter.ai) | `OPENROUTER_API_KEY` | `google/veo-3.1-lite` (video), `bytedance-seed/seedream-4.5` (image) |

```bash
npm run va -- render bp_xxx -o video.mp4 --generate-broll --broll-provider fal --broll-model fal-ai/kling-video/v2.1/master/text-to-video
npm run va -- make script.txt -o video.mp4 --generate-broll --broll-provider higgsfield --broll-kind image
```
MCP: `render_video {blueprintId, generateBroll: true, brollProvider: "openrouter"}`. `get_capabilities` and
`npm run va -- doctor` list what's configured. `BROLL_PROVIDER` sets the default.

**Who plans the script.** The agent you're talking to can plan the shots itself with `create_blueprint_from_segments`
(no key). For server-side planning (`analyze_script`, `make_video`, the web app), the first key found is used, in
this order: Gemini, Claude (`ANTHROPIC_API_KEY`, model `claude-opus-5-5`), OpenAI (`OPENAI_API_KEY`, `gpt-6.2-sol`),
OpenRouter (`OPENROUTER_API_KEY`, any model). `PLANNER=anthropic|openai|openrouter|gemini` picks one, and
`ANTHROPIC_MODEL` / `OPENAI_MODEL` / `OPENROUTER_MODEL` change the model. Watching video still needs Gemini.

**2. Your agent generates them with its own connectors** (Higgsfield MCP, OpenArt MCP, fal MCP, or any other):
1. `broll_jobs {blueprintId}` lists every shot without a picture, with a ready-to-use prompt, duration and aspect ratio.
2. The agent generates each shot with its tools, using your Higgsfield/OpenArt plan and credits.
3. `attach_media {blueprintId, items: [{segmentId, media: "<result url>"}]}` downloads the results onto the shots.
4. `render_video` makes the MP4.

In Grok Bot or Claude chat, add the Higgsfield or OpenArt connector next to Video Architect and ask:
*"Plan this script with Video Architect, make the B-roll with Higgsfield, attach it and render."*

### CLI
```bash
npm run va -- make script.txt -o video.mp4 --platform tiktok      # script → MP4
npm run va -- make raw.mov -o cut.mp4 --instructions "under 45s"  # footage → rough cut MP4
npm run va -- analyze script.txt --platform tiktok                # plan only
npm run va -- attach bp_xxx seg_002 ~/clips/city.mp4              # your B-roll on a shot
npm run va -- render bp_xxx -o video.mp4 --generate-broll         # render (Veo fills the gaps)
npm run va -- video ./final.mp4 --task review_cut --blueprint bp_xxx
npm run va -- export bp_xxx all -o exports/my-short               # timelines, captions, shot list
npm run va -- media add ~/music/bed.mp3                           # register media → med_…
```
`npm run va --` and `npx -y github:Barskie/-Video-Architect` are interchangeable.

### MCP tools

| Tool | Purpose |
|---|---|
| `find_clips` / `look_at_clip` / `pull_clip` | **Find real clips**, see their frames, download just the part you want |
| `broll_for_script` | B-roll for a script or timed transcript: options per moment, or a folder of clips |
| `make_edit_kit` / `render_edit_kit` | Folder of clips, voice, captions and `edit.json` to edit in / new MP4 from it (local only) |
| `make_video` | **Script or footage → finished MP4** in one call |
| `render_video` / `get_render` | Render a blueprint (background job; `waitSec` blocks) / check on it |
| `add_media` / `list_media` | Add footage, B-roll, images, music (`filePath` locally, `url`, or `base64`) |
| `create_upload_link` / `get_upload` | Upload page for the user's own files (chat apps) / what's been uploaded |
| `broll_jobs` / `attach_media` | Shots that need pictures, with prompts / attach generated media URLs to shots |
| `analyze_script` | Script → timed blueprint (`mode`: auto / ai / heuristic) |
| `analyze_video` | Gemini watches a video: `plan_edit`, `review_cut`, `breakdown` |
| `create_blueprint_from_segments` | Bring your own LLM: submit segments; the server does timing, defaults, links, QA |
| `edit_segments` | Atomic update / insert / delete / move / split, including `patch.media` to attach B-roll |
| `retime_blueprint` | Conform to new fps, aspect, pace, `targetDurationSec` |
| `export_blueprint` | OTIO, FCPXML, FCP7 XML, EDL, SRT/VTT, CSV, Markdown, generation JSONL |
| `get_blueprint` / `list_blueprints` / `import_blueprint` / `delete_blueprint` / `get_capabilities` | The rest |

### REST quick start
```bash
curl -X POST localhost:3000/api/v1/videos/make -H 'content-type: application/json' \
  -d '{"script":"Stop scrolling. This changes everything.","settings":{"platform":"tiktok"},"waitSec":120}'
# → {"status":"done","video":{"downloadUrl":"http://localhost:3000/renders/rnd_….mp4",…}}

curl -X POST 'localhost:3000/api/v1/media?name=raw.mov' -H 'content-type: video/quicktime' --data-binary @raw.mov
# → {"id":"med_…",…}   then POST /api/v1/videos/make {"video":"med_…","instructions":"under 45s"}
```

## Built for AI video-editing workflows

- **3–5 s hook window.** The hook is the opening `hookMinSec`–`hookMaxSec` (default 3–5 s). It can be one shot or several fast cuts; `HOOK_TOO_LONG` fires if it runs long.
- **A-roll + B-roll.** Footage-based blueprints keep source in/out points. The renderer cuts the real footage; OTIO / FCP7 XML / FCPXML get an A-roll track with B-roll above it; the EDL is the A-roll rough cut.
- **Frame-accurate timing.** Integer frames everywhere; 23.976, 24, 25, 29.97, 30, 50, 59.94, 60 fps (NTSC exact). LLM timestamps are ignored.
- **Stable IDs and revisions.** `expectedRevision` blocks lost updates when several agents edit one blueprint.
- **Auto-relink.** Timelines point at `<segmentId>.mp4`, matching `generation_jsonl` output names and the renderer's B-roll folder.
- **QA checks.** `HOOK_TOO_LONG`, `SEGMENT_TOO_LONG`, `SCRIPT_MISMATCH`, `PACE_TOO_FAST`, `REPEATED_VISUAL`, `AI_FALLBACK`, `CUT_FROM_SOURCE`.
- **Resilient AI.** Gemini calls retry with backoff and are schema-validated; `auto` mode falls back to the offline planner. Voice clips are cached, so re-renders don't pay for them again.

## Security

- `GEMINI_API_KEY` stays on the server, never in the browser.
- Set `API_TOKEN` before exposing the app; `/api/*` and `/mcp` then need `Authorization: Bearer …` (or the token in the URL: `/mcp/k/<token>` or `?key=`). URLs with the token are secrets, so don't share them. Finished videos are served at unguessable `/renders/<id>.mp4` links so players and bots can fetch them; treat those links like share links.
- Upload links (`/upload/<id>`) are unguessable, expire (24 h by default, 7 days at most), take at most 50 files, and only add files; nobody can read the library through them.
- Provider keys (fal, Higgsfield, OpenRouter) stay on the server. Generations spend credits, so cap them with `maxGeneratedClips`.
- Rate limits apply to all calls, and more tightly to AI, video and render calls.
- Web pages are pulled with yt-dlp. A shared server only does that for YouTube and ignores yt-dlp config on the machine; private addresses are refused.
- URLs must be https; private/internal addresses are refused on every redirect; downloads and uploads are size-capped (`MAX_VIDEO_MB`, `MAX_UPLOAD_MB`).
- Without `API_TOKEN` the server is for your own computer: it only answers at `localhost` or an IP address (or `APP_URL`'s host) and refuses requests from other websites, so a page in your browser can't drive it. Set `API_TOKEN` to put it on a domain.
- Uploaded files that aren't plain video, audio or images (SVG, HTML…) are served as downloads, never run in the browser.
- Local file paths only work in the CLI and the stdio MCP server. A web server never reads paths unless you set `ALLOW_LOCAL_FILES=true`, and only do that on your own computer.

## Development

```bash
npm test        # vitest: timing, exporters, service, REST, MCP, rendering (needs ffmpeg)
npm run lint    # tsc --noEmit
npm run va -- doctor
```

Layout: `src/core/` holds the shared model, timing and exporters. `server/` holds Express (`app.ts`), MCP (`mcp.ts`),
Gemini (`gemini.ts`, `video.ts`), rendering (`render.ts`, `pipeline.ts`, `voice.ts`, `ffmpeg.ts`), the media library
(`media.ts`), render jobs (`jobs.ts`), the CLI and the inbox processor. `src/App.tsx` is the UI.
