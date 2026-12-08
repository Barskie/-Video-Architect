import type { ProductionSettings } from "./schema";

const PLATFORM_NOTES: Record<ProductionSettings["platform"], string> = {
  youtube: "Long-form YouTube: re-hook every ~30s with pattern interrupts; 4K-friendly B-roll.",
  youtube_shorts: "YouTube Shorts: vertical, loopable ending, captions safe area in the middle third.",
  tiktok: "TikTok: vertical, native-feeling, meme-literate, trending sound beds, text on screen in first second.",
  instagram_reels: "Reels: vertical, polished aesthetic, bold kinetic captions, strong first frame.",
  x: "X/Twitter: muted autoplay — rely on on-screen text; square or 16:9.",
  linkedin: "LinkedIn: professional tone, muted autoplay, clear on-screen text, avoid edgy memes.",
  generic: "General social video.",
};

/** Builds the instruction for an LLM to turn a script into a blueprint draft. */
export function buildArchitectPrompt(script: string, settings: ProductionSettings, now = new Date()): string {
  const month = now.toLocaleString("en-US", { month: "long", year: "numeric" });
  const maxWords = Math.floor((settings.segmentMaxSec * settings.wordsPerMinute) / 60);
  return `Act as a High-Speed Video Production Architect working inside an AI video editing pipeline.
Create a production blueprint that enables rapid editing and maximum viewer retention.

PRODUCTION SETTINGS
- Platform: ${settings.platform} — ${PLATFORM_NOTES[settings.platform]}
- Aspect ratio: ${settings.aspectRatio}; frame rate: ${settings.fps} fps
- Narration pace: ~${settings.wordsPerMinute} words/minute
- Segment length: ${settings.segmentMinSec}-${settings.segmentMaxSec}s (≈ ${maxWords} spoken words max per segment)
- Text-to-video model for prompts: ${settings.generativeModel}
${settings.targetDurationSec ? `- Target runtime: ${settings.targetDurationSec}s\n` : ""}
RULES
1. SEGMENTATION: Split the script VERBATIM into consecutive segments of ${settings.segmentMinSec}-${settings.segmentMaxSec}s (visual swap logic). Concatenating every "segment" field must reproduce the whole script. Do not invent timestamps; timing is computed downstream.
2. THE HOOK: The opening ${settings.hookMinSec}-${settings.hookMaxSec} seconds are the hook. It may be one shot or 2-3 fast cuts, but it must be complete by ${settings.hookMaxSec}s. Give it the strongest visuals, an onScreenText line, and an impact sfx. Open on the most surprising claim, question or visual — never a greeting or channel intro.
3. VISUALS: For each segment give a concrete visualConcept, primarySubject (2-4 words), shotType, cameraMovement and transition. Vary shots so consecutive segments never look alike.
4. SEARCH: stockQuery = 1-3 short, literal stock-footage search phrases (no URLs). memeReference = a well-known reaction/meme/viral clip idea when it fits, otherwise an empty string.
5. AUDIO: audioVibe = music direction or trending-audio style for ${month}; sfx = one sound-effect cue.
6. AI PROMPTS: generationPrompt = a technical ${settings.generativeModel} prompt (subject, action, setting, lens, lighting, camera move, mood, ${settings.aspectRatio}). No dialogue or on-screen text in the prompt. negativePrompt = artifacts to avoid.
7. Never fabricate URLs. Return JSON only.

SCRIPT
"""
${script}
"""`;
}

/** Instructions for Gemini when it watches a video (multimodal: frames + audio). */
export function buildVideoPrompt(
  task: "plan_edit" | "review_cut" | "breakdown",
  settings: ProductionSettings,
  extra?: { instructions?: string; blueprintSummary?: string },
): string {
  const hook = `${settings.hookMinSec}-${settings.hookMaxSec}s`;
  const notes = extra?.instructions ? `\nEDITOR NOTES FROM THE USER\n${extra.instructions}\n` : "";
  const common = `You are watching the attached video — use BOTH the visuals and the audio, not just the speech. All times are seconds from the start of the video (decimals allowed). Be precise: place in/out points on natural pauses and visual cut points.
Target platform: ${settings.platform} (${settings.aspectRatio}). Hook window: ${hook}.${notes}`;

  switch (task) {
    case "plan_edit":
      return `Act as a senior video editor building a high-retention rough cut from this raw footage (A-roll).
${common}
TASKS
1. Watch everything. Identify usable takes. Remove dead air, false starts, flubbed lines, repeated takes (keep the best one), and off-topic tangents.
2. Output the kept material as consecutive segments IN EDIT ORDER, each with sourceInSec/sourceOutSec into the original video. Keep each segment ${settings.segmentMinSec}-${settings.segmentMaxSec + 2}s where speech allows; split long takes at sentence or breath boundaries.
3. HOOK: the edit's first ${hook} must hook the viewer. If the strongest line occurs later, you MAY reorder it to the front as a cold open.
4. For each segment: "segment" = the exact words spoken in that range; "visibleNow" = what the camera actually shows; broll = true when the shot would benefit from a cut-away (talking head lingering, abstract concept, a named thing worth showing), false when the A-roll itself is strong (emotion, demonstration, eye contact on a key line).
5. When broll is true, describe the cut-away in visualConcept and give stockQuery and a ${settings.generativeModel} generationPrompt for it. onScreenText = punchy caption if useful; sfx = cue.
6. List what you cut and why in "removed".`;
    case "review_cut":
      return `Act as a retention-focused editor and YouTube/TikTok strategist reviewing this edited video.
${common}${extra?.blueprintSummary ? `\nIt was edited from this planned blueprint — flag places where the cut deviates from it:\n${extra.blueprintSummary}\n` : ""}
Score 0-10 overall and for the hook (does it land within ${hook}?). Report average shot length. List concrete timestamped issues (dead air, slow pacing, missing visual change for >${settings.segmentMaxSec}s, unreadable or mistimed text, audio problems, jump-cut jank, weak ending, unclear payoff) with a specific fix for each, and the video's strengths.`;
    case "breakdown":
      return `Act as a video analyst reverse-engineering why this video works so another editor can emulate its style.
${common}
List every shot (cut-to-cut) with start/end, what is shown, shot type, on-screen text and audio (music/sfx/voice). Describe the hook (when it ends, technique, why it works), the average shot length, style notes (captions, color, transitions, pacing changes), and practical replication tips.`;
  }
}
