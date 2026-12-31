---
name: video-architect
description: Find real B-roll and edit videos with Video Architect. Searches YouTube, Giphy, Pexels, Pixabay, Wikimedia and NASA, looks at frames, and pulls the exact seconds needed, for a script, a transcript, or a video already being edited. Also turns a script, an idea or raw footage into a finished MP4 (3-5 s hook, voiceover, captions), and writes an edit kit folder to edit in. Use whenever the user wants B-roll, clips, memes, reaction GIFs or stock footage, gives a script or transcript to illustrate, or asks for a video, reel, TikTok, short, edit, cut-down or captions.
---

# Video Architect

You run Video Architect on the user's computer (Claude Code, Codex) or your own cloud computer (Grok Bot), so files
the user gives you, files you create, and the MP4 it renders are all local paths. The tools are the `video-architect`
MCP server. If they aren't loaded, run the same steps with the CLI, which prints JSON:
`npx -y github:Barskie/-Video-Architect <command>` (`help` lists commands).

## 0. First time, or when something is missing

1. Run `npx -y github:Barskie/-Video-Architect doctor` (the first run installs it, about a minute).
2. If the `video-architect` tools aren't connected, add the MCP server: command `npx`, arguments
   `-y github:Barskie/-Video-Architect mcp` (Claude Code: `claude mcp add video-architect -- npx -y github:Barskie/-Video-Architect mcp`;
   Codex: `codex mcp add video-architect -- npx -y github:Barskie/-Video-Architect mcp`).
3. `get_capabilities` (or `doctor`):
   - `rendering.ffmpeg` null → install ffmpeg (`brew install ffmpeg`, `sudo apt-get install -y ffmpeg`) or tell the user.
   - `aiPlanner` null → **no key is needed for you to plan**: write the shots yourself (section 4, step 1).
   - `videoUnderstanding` null → nothing can watch footage and there's no AI voice (the computer's own voice is used
     if it has one). Only Gemini watches video, so offer the user a `GEMINI_API_KEY` if they want those.
4. Keys never go in the chat or in a file you write. The user saves them themselves:
   - Claude Code / Codex / any terminal: the user runs `npx -y github:Barskie/-Video-Architect setup` (hidden typing,
     saved to `~/.video-architect/.env`; in Claude Code they can type `! npx -y github:Barskie/-Video-Architect setup`).
   - Grok Bot: ask for `GEMINI_API_KEY` with the secure secret card.
   Then restart the MCP server (or start a new session) so it reads the key.
   Keys: `GEMINI_API_KEY` (watch video, voice, planning, Veo), `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` /
   `OPENROUTER_API_KEY` (server-side planning), `FAL_KEY`, `HF_API_KEY_ID` + `HF_API_KEY_SECRET` (B-roll models).

## 1. Find B-roll (works on its own)

Use this whenever the user needs clips, including for a video they're already editing with you or another tool. No
script, blueprint or render is needed.

1. **`find_clips`** with 2-4 concrete, filmable words. Search for what the camera would see ("crowded subway platform"),
   not the idea ("feeling overwhelmed"). You get refs and a numbered picture of the thumbnails: look at it and choose.
   - `pexels`, `pixabay`: clean stock · `giphy`: memes and reactions · `youtube`: real events, people, movie and viral
     moments · `wikimedia`, `nasa`: places, history, science, space.
2. **`look_at_clip`** shows frames with their times. Find the best few seconds; zoom in with `startSec`/`durationSec`.
3. **`pull_clip`** with `startSec` and `durationSec` takes just that part. `outputDir` saves it in the user's project;
   `blueprintId` + `segmentId` puts it on a shot. It also takes any https link the user or a web search gives you.

**A whole script or transcript:** `broll_for_script`. Read the text yourself, choose the moments worth showing, and pass
`moments` with your own search words: that beats the keyword fallback you get from passing only `text`. SRT, VTT and
`[00:12]` transcripts keep their times. `mode: "options"` lists choices per moment; `mode: "pull"` with `outputDir`
saves the clips plus `broll.json` (when each one goes in) and `credits.md`. Lay them over the user's existing edit at
those times.

Automatic picks (`mode: "pull"`, `findBroll`) are a first draft: they match words, not pictures. Check each one with
`look_at_clip` and swap any that show a title slate, a logo or the wrong thing.

CLI: `clips find "crowded subway"`, `clips look <ref> -o sheet.jpg` (then open the picture), `clips pull <ref> --start 12
--duration 4 -o ./broll`, `broll transcript.srt -o ./broll`.

**Rights.** Each clip says `free`, `credit` (name the author) or `check` (someone else owns it: most YouTube and Giphy
clips). Use `check` clips when the user wants them, and tell them which ones they are so they can decide before
publishing. Use `rights: "reusable"` when the video is an ad or the user wants no risk.

**Sources not set up?** `get_capabilities` → `clipSources` says what each needs. Pexels, Pixabay and Giphy keys are free
(`setup PEXELS_API_KEY`, saved by the user). YouTube and other sites need yt-dlp: run
`npx -y github:Barskie/-Video-Architect install-ytdlp`. YouTube often refuses cloud computers; use other sources there.

## 2. Edit kit: a folder you edit in

`make_edit_kit {blueprintId, outputDir, findBroll: true}` (CLI: `kit <blueprintId|script.txt> -o ./edits/name --find-broll`)
writes one ready clip per shot, the narration, captions, credits, `preview.mp4` and `edit.json`, the timeline. Change
`edit.json` (order, lengths, clips, text, music), then `render_edit_kit {dir}` for a new MP4. Or take the files into
ffmpeg, Remotion, HyperFrames or the user's own workflow. `EDITING.md` in the folder has the details. Check your work with
`look_at_clip` on the MP4.

## 3. Quick path: "make me a video"

`make_video` with `script` (the narration, or write one from the user's idea and show it first) or `video` (path of
footage the user gave you), plus `settings.platform` (`tiktok`, `instagram_reels`, `youtube_shorts`, `youtube`…) and
`instructions` (for example "under 45 seconds"). Vertical platforms default to 9:16. Poll `get_render` with
`waitSec` until `status` is `done`, then give the user the MP4 at `video.path` (attach it to your reply where your app
can send files) and mention any `warnings`. Shots with no picture render as captioned title cards, so fill them
with real clips: add `findBroll: true`, or pick clips yourself (section 1). Without an AI planner key, `make_video` falls back to a simple offline plan; for a better cut from a
script, plan it yourself (section 4) and render that.

## 4. Careful path

1. **Plan**: write the shots yourself and send them with `create_blueprint_from_segments` (`segments: [{segment:
   "<exact narration>", visualConcept, stockQuery, onScreenText, shotType, cameraMovement, generationPrompt}]`, with `stockQuery` as clip
   search words, 2-4 s of
   narration each, the opening hook landing within 3-5 s, every word of the script kept in order). The server
   times, checks and renders it. This needs no key and is usually best when you are a strong model. Or call
   `analyze_script` to let the server plan with its own key, or `analyze_video` with task `plan_edit` and `filePath` for footage (Gemini watches
   it, drops dead air and bad takes, and keeps source in/out points). Already have shots? `create_blueprint_from_segments`.
2. **QA**: fix every `qa` warning with `edit_segments` (pass `expectedRevision`). The hook must land within 3-5 s
   (`HOOK_TOO_LONG`: tighten it or split it into fast cuts). Restore lines flagged `SCRIPT_MISMATCH`.
3. **B-roll** (section 5).
4. **Render**: `render_video` (`voiceover` auto|gemini|system|none, `voice`, `quality` draft for a quick look,
   `music` with a path), then `get_render`.
5. **Review**: `analyze_video` task `review_cut` with `filePath` of the MP4 and `blueprintId`. Apply the
   high-severity fixes and render again.

## 5. Pictures for each shot

`broll_jobs {blueprintId}` lists every shot that still needs a picture, with search words, a ready prompt, its duration
and the video's aspect ratio. Fill them any of these ways, then render again.

- **Real clips, free (start here)**: `find_clips` → `look_at_clip` → `pull_clip` with `blueprintId` and `segmentId`. Or
  `findBroll: true` on `render_video` / `make_edit_kit` to fill the rest automatically.
- **The user's own clips and photos**: attachments in the chat are files on your computer; attach their paths
  with `attach_media`.
- **Make them yourself** with your own image and video creation: use each shot's prompt, the blueprint's aspect
  ratio, and a clip at least as long as the shot. Save each result as a file and attach its path.
- **Higgsfield, OpenArt, fal or other connected apps**: generate from the same prompts and attach the result URLs.
- **Let Video Architect generate them**: `render_video` with `generateBroll: true`, `brollProvider`
  (veo, fal, higgsfield or openrouter, whichever `get_capabilities.generators` lists), optional `brollModel`,
  `brollKind: "image"` for stills, and `maxGeneratedClips`.

Generating images and video spends the user's credits. Say how many shots and which tool, and get a yes first.

## 6. Hand-off files

For editors: `export_blueprint` with `otio`, `fcpxml` (Final Cut), `fcp7xml` (Premiere/Resolve), `edl`, `srt`/`vtt`
captions, `markdown`/`csv` shot lists. Save them next to the MP4 and send them if asked.

## Rules

- Keep files in the user's project folder. In Grok Bot use `/workspace/videos/<project>/` so other Bots can find them.
- When the user already has an edit going, only add what they asked for (usually clips); don't re-plan or re-render it.
- Ask for platform and aspect ratio only when they aren't clear. Don't invent timestamps; the tool times every shot.
- Posting to social accounts, emailing, or anything public needs the user's approval first.
- Report what you did: the MP4, its length, how many shots have real pictures versus title cards, clips marked `check`, and any warnings.
