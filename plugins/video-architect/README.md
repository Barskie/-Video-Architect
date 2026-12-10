# Video Architect plugin (Grok Bot, Cursor)

Gives an agent the `video-architect` MCP tools and a skill for using them. The server runs **on the agent's own
computer** (`npx -y github:Barskie/-Video-Architect mcp`), so files you attach in chat, clips the agent generates,
and the finished MP4 are all local. No public server needed.

## Grok Bot: set it up by asking

Send this to any Bot (it shares the setup with your other Bots):

> Set up Video Architect for making videos:
> 1. In your terminal, run `npx -y github:Barskie/-Video-Architect doctor` and install anything it says is missing.
> 2. Add an MCP server by command, named `video-architect`: command `npx`, arguments `-y github:Barskie/-Video-Architect mcp`.
> 3. Ask me for `GEMINI_API_KEY` with the secure secret card.
> 4. Save the instructions at https://github.com/Barskie/-Video-Architect/blob/main/plugins/video-architect/skills/video-architect/SKILL.md as a skill called "Video Architect".
> 5. Run `get_capabilities` and tell me what's ready.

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
| `GEMINI_API_KEY` | AI shot planning, watching footage, AI voiceover, Veo B-roll. Without it: offline planning, captions, title cards. |
| `OPENROUTER_API_KEY` | Script planning with any OpenRouter model; OpenRouter image/video models for B-roll |
| `FAL_KEY` | fal.ai image/video models for B-roll (Veo, Kling, Seedance, Flux…) |
| `HF_API_KEY_ID` + `HF_API_KEY_SECRET` | Higgsfield API models for B-roll |

Give keys with the secure secret card, never in chat. B-roll can also come from the Bot's own image and video
creation, or from Higgsfield / OpenArt connectors: the skill covers all of these.

## Plugin layout

`.cursor-plugin/plugin.json` (manifest), `mcp.json` (the stdio server), `skills/video-architect/SKILL.md`.
The repo root's `.cursor-plugin/marketplace.json` lists it, so the repo can be imported as a plugin marketplace.
