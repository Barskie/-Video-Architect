---
name: video-architect
description: Make short videos with Video Architect on your own computer. Turns a script, an idea, or raw footage the user sends into a finished MP4 (shot plan with a 3-5 s hook, voiceover, captions, B-roll) and sends it back in the chat. Also cuts long footage down, reviews an edit, breaks down a reference video, and exports Premiere/Resolve/Final Cut timelines. Use whenever the user asks for a video, reel, TikTok, short, edit, cut-down, captions or B-roll.
---

# Video Architect

You run Video Architect on your own computer, so files the user attaches, files you create, and the MP4 it renders
are all local paths. The tools are the `video-architect` MCP server. If those tools aren't loaded, run the same steps
with the CLI, which prints JSON: `npx -y github:Barskie/-Video-Architect <command>` (`help` lists commands).

## 0. First time, or when something is missing

1. Run `npx -y github:Barskie/-Video-Architect doctor` in the terminal (the first run installs it, about a minute).
2. If the `video-architect` tools aren't connected, add an MCP server by command: command `npx`, arguments
   `-y github:Barskie/-Video-Architect mcp`.
3. `get_capabilities` (or `doctor`):
   - `rendering.ffmpeg` null → install ffmpeg (`sudo apt-get install -y ffmpeg`) or tell the user.
   - `videoUnderstanding` null → no Gemini key. Planning still works offline and videos still render, but nothing
     can watch footage and there's no AI voice. Ask the user for `GEMINI_API_KEY` with the secure secret card,
     never in chat or a file, then restart the MCP server so it sees the new variable.
   - Optional keys, same way, only if the user wants them: `OPENROUTER_API_KEY`, `FAL_KEY`,
     `HF_API_KEY_ID` + `HF_API_KEY_SECRET` (more planners and image/video models).

## 1. Quick path: "make me a video"

`make_video` with `script` (the narration, or write one from the user's idea and show it first) or `video` (path of
footage the user attached), plus `settings.platform` (`tiktok`, `instagram_reels`, `youtube_shorts`, `youtube`…) and
`instructions` (for example "under 45 seconds"). Vertical platforms default to 9:16. Poll `get_render` with
`waitSec` until `status` is `done`, then **send the MP4 at `video.path` to the conversation** and mention any
`warnings`. Shots with no picture render as captioned title cards, so offer B-roll next (section 3).

## 2. Careful path

1. **Plan**: `analyze_script`, or `analyze_video` with task `plan_edit` and `filePath` for footage (Gemini watches
   it, drops dead air and bad takes, and keeps source in/out points). Already have shots? `create_blueprint_from_segments`.
2. **QA**: fix every `qa` warning with `edit_segments` (pass `expectedRevision`). The hook must land within 3-5 s
   (`HOOK_TOO_LONG`: tighten it or split it into fast cuts). Restore lines flagged `SCRIPT_MISMATCH`.
3. **B-roll** (section 3).
4. **Render**: `render_video` (`voiceover` auto|gemini|system|none, `voice`, `quality` draft for a quick look,
   `music` with a path), then `get_render`.
5. **Review**: `analyze_video` task `review_cut` with `filePath` of the MP4 and `blueprintId`. Apply the
   high-severity fixes and render again.

## 3. B-roll: pictures for each shot

`broll_jobs {blueprintId}` lists every shot that still needs a picture, with a ready prompt, its duration and the
video's aspect ratio. Fill them any of these ways, then `attach_media` (`media` = a local path, an https URL or a
`med_` id) and render again.

- **The user's own clips and photos**: attachments in the chat are files on your computer; attach their paths.
- **Make them yourself** with your own image and video creation: use each shot's prompt, the blueprint's aspect
  ratio, and a clip at least as long as the shot. Save each result as a file and attach its path.
- **Higgsfield, OpenArt, fal or other connected apps**: generate from the same prompts and attach the result URLs.
- **Let Video Architect generate them**: `render_video` with `generateBroll: true`, `brollProvider`
  (veo, fal, higgsfield or openrouter, whichever `get_capabilities.generators` lists), optional `brollModel`,
  `brollKind: "image"` for stills, and `maxGeneratedClips`.

Generating images and video spends the user's credits. Say how many shots and which tool, and get a yes first.

## 4. Hand-off files

For editors: `export_blueprint` with `otio`, `fcpxml` (Final Cut), `fcp7xml` (Premiere/Resolve), `edl`, `srt`/`vtt`
captions, `markdown`/`csv` shot lists. Save them next to the MP4 and send them if asked.

## Rules

- Keep the user's files and results in `/workspace/videos/<project>/` so other Bots can find them.
- Ask for platform and aspect ratio only when they aren't clear. Don't invent timestamps; the tool times every shot.
- Posting to social accounts, emailing, or anything public needs the user's approval first.
- Report what you did: the MP4, its length, how many shots have real pictures versus title cards, and any warnings.
