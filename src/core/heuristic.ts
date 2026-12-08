import type { BlueprintDraft, ProductionSettings, SegmentDraft } from "./schema";
import { extractKeywords, splitSentences, wordCount } from "./text";

/**
 * Deterministic, offline segmentation. Used when no LLM key is configured,
 * when a caller asks for `mode: "heuristic"`, and as a fallback if the LLM
 * call fails. Splits narration into chunks that fit the max segment length.
 */
export function heuristicDraft(script: string, settings: ProductionSettings, title?: string): BlueprintDraft {
  const maxWords = Math.max(3, Math.floor((settings.segmentMaxSec * settings.wordsPerMinute) / 60));
  const hookWords = Math.max(3, Math.floor((settings.hookMaxSec * settings.wordsPerMinute) / 60));

  const chunks: string[] = [];
  for (const sentence of splitSentences(script)) {
    const limit = chunks.length === 0 ? hookWords : maxWords;
    chunks.push(...chunkByWords(sentence, limit, maxWords));
  }
  if (chunks.length === 0) chunks.push(script.trim());

  const segments: SegmentDraft[] = chunks.map((text, i) => {
    const keywords = extractKeywords(text, 4);
    const subject = keywords.slice(0, 2).join(" ") || "subject";
    return {
      segment: text,
      primarySubject: subject,
      visualConcept:
        i === 0
          ? `Hook: bold, high-contrast visual of ${subject} that stops the scroll`
          : `B-roll illustrating "${keywords.slice(0, 3).join(", ") || text}"`,
      stockQuery: [keywords.slice(0, 3).join(" ") || subject, subject].filter((v, idx, arr) => arr.indexOf(v) === idx),
      memeReference: `${subject} reaction`,
      onScreenText: i === 0 ? text.split(" ").slice(0, 5).join(" ").toUpperCase() : "",
      sfx: i === 0 ? "impact hit" : "whoosh",
    };
  });

  const firstSentence = splitSentences(script)[0] ?? script;
  return {
    title: title?.trim() || firstSentence.split(" ").slice(0, 8).join(" ").replace(/[.!?…]+$/, "") || "Untitled",
    overallTone: "Fast-paced, high-retention (heuristic plan — run AI mode for richer creative direction)",
    segments,
  };
}

function chunkByWords(sentence: string, firstLimit: number, limit: number): string[] {
  const words = sentence.split(/\s+/).filter(Boolean);
  if (wordCount(sentence) <= firstLimit) return [sentence];
  const out: string[] = [];
  let current: string[] = [];
  let currentLimit = firstLimit;
  for (const w of words) {
    current.push(w);
    // Prefer breaking on commas/semicolons once we're past half the limit.
    const softBreak = /[,;:—–]$/.test(w) && current.length >= currentLimit / 2;
    if (current.length >= currentLimit || softBreak) {
      out.push(current.join(" "));
      current = [];
      currentLimit = limit;
    }
  }
  if (current.length) {
    // Avoid a tiny orphan tail: merge into previous if very short.
    if (current.length < 3 && out.length) out[out.length - 1] += " " + current.join(" ");
    else out.push(current.join(" "));
  }
  return out;
}
