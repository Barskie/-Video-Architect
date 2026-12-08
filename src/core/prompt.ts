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
2. THE HOOK: Segment 1 is the hook and must land within ${settings.hookMaxSec}s — give it the strongest visual, an onScreenText line, and an impact sfx.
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
