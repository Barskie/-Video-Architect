# Video Architect plugin (Claude Code, Codex, Grok Bot, Cursor)

Gives an agent the `video-architect` MCP tools and a skill for using them. The server runs **on the agent's own
computer** (`npx -y github:Barskie/-Video-Architect mcp`), so your files, clips the agent generates, and the finished
MP4 are all local. No public server needed, and no key needed: the agent can plan the shots itself.

## What to ask for

- *"Find B-roll for this script."* / *"Here's my transcript (SRT). Pull clips and put them in ./broll with the times."*
- *"Find a shocked reaction GIF and a crowded subway clip for the edit we're working on."*
- *"Go to this YouTube link and grab the part where the bridge falls."*
- *"Make an edit kit from this script, then cut it to 30 seconds."*

## Claude Code

```text
/plugin install video-architect --marketplace Barskie/-Video-Architect
```

## Codex

```bash
codex plugin marketplace add Barskie/-Video-Architect
```
then install **Video Architect** from `/plugins`. Tools only: `codex mcp add video-architect -- npx -y github:Barskie/-Video-Architect mcp`.

## Keys on your computer (Claude Code, Codex)

```bash
npx -y github:Barskie/-Video-Architect setup
```
Hidden typing; saved to `~/.video-architect/.env`, which only you can read. In Claude Code you can run it from the
prompt as `! npx -y github:Barskie/-Video-Architect setup`. Restart the session afterwards.

## Grok Bot: set it up by asking

Send this to any Bot (it shares the setup with your other Bots):

> Set up Video Architect for making videos:
> 1. In your terminal, run `npx -y github:Barskie/-Video-Architect doctor` and install anything it says is missing.
> 2. Add an MCP server by command, named `video-architect`: command `npx`, arguments `-y github:Barskie/-Video-Architect mcp`.
> 3. Run `npx -y github:Barskie/-Video-Architect install-ytdlp`, so you can pull web clips.
> 4. Ask me for these free keys with the secure secret card: `PEXELS_API_KEY`, `PIXABAY_API_KEY`, `GIPHY_API_KEY`. Also ask for `GEMINI_API_KEY` if I want you to watch my footage.
> 5. Save the instructions at https://github.com/Barskie/-Video-Architect/blob/main/plugins/video-architect/skills/video-architect/SKILL.md as a skill called "Video Architect".
> 6. Run `get_capabilities` and tell me what's ready.

Or add the server yourself in the desktop app: **Connect apps → Add a custom connector**, Type **Command**,
Command `npx`, Arguments `-y github:Barskie/-Video-Architect mcp`.

Then just ask:

- *"Turn this script into a TikTok and send me the video."*
- *(attach a video)* *"Cut this down to a 40-second reel with captions."*
- *"Make the B-roll for every empty shot yourself, attach it, and render again."*
- *"Every Monday, turn the newest script in my Drive folder into a short and send it to me."* (a routine)

## Keys

| Key | What it adds |
|---|---|
| *(none)* | The agent plans the shots itself; captions, title cards, the computer's own voice |
| `GEMINI_API_KEY` | Watching footage (rough cuts, reviews), AI voiceover, Veo B-roll, server-side planning |
| `PEXELS_API_KEY`, `PIXABAY_API_KEY` (both free) | Stock clips for B-roll |
| `GIPHY_API_KEY` (free) | Memes and reaction clips |
| `ANTHROPIC_API_KEY` | Server-side planning with Claude |
| `OPENAI_API_KEY` | Server-side planning with OpenAI |
| `OPENROUTER_API_KEY` | Server-side planning with any OpenRouter model; OpenRouter image/video models for B-roll |
| `FAL_KEY` | fal.ai image/video models for B-roll (Veo, Kling, Seedance, Flux…) |
| `HF_API_KEY_ID` + `HF_API_KEY_SECRET` | Higgsfield API models for B-roll |

In Grok Bot, give keys with the secure secret card. Never paste a key into a chat. B-roll can also come from the Bot's own image and video
creation, or from Higgsfield / OpenArt connectors: the skill covers all of these.

## Plugin layout

`.claude-plugin/plugin.json` + `.mcp.json` (Claude Code, Codex), `.cursor-plugin/plugin.json` + `mcp.json`
(Cursor, Grok Bot), and one shared `skills/video-architect/SKILL.md`. The repo root's `.claude-plugin/marketplace.json`
and `.cursor-plugin/marketplace.json` list it, so the repo works as a plugin marketplace in each app.
