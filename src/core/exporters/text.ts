/** Text-based exports: captions, shot lists, and generation manifests. */
import type { VideoBlueprint } from "../schema";
import { secondsToClock } from "../timecode";
import { brollSegments, mediaFileName, frameSize, type NleExportOptions } from "./nle";

export function toSrt(bp: VideoBlueprint): string {
  return bp.segments
    .map((seg, i) => `${i + 1}\n${secondsToClock(seg.startSec, ",")} --> ${secondsToClock(seg.endSec, ",")}\n${seg.segment}\n`)
    .join("\n");
}

export function toVtt(bp: VideoBlueprint): string {
  const cues = bp.segments
    .map((seg) => `${seg.id}\n${secondsToClock(seg.startSec, ".")} --> ${secondsToClock(seg.endSec, ".")}\n${seg.segment}\n`)
    .join("\n");
  return `WEBVTT\n\n${cues}`;
}

const CSV_COLUMNS = [
  "id",
  "index",
  "isHook",
  "timestamp",
  "endTimestamp",
  "startSec",
  "endSec",
  "durationSec",
  "sourceInSec",
  "sourceOutSec",
  "broll",
  "segment",
  "visualConcept",
  "primarySubject",
  "shotType",
  "cameraMovement",
  "transition",
  "onScreenText",
  "stockQuery",
  "memeReference",
  "audioVibe",
  "sfx",
  "generationPrompt",
  "negativePrompt",
] as const;

function csvCell(value: unknown): string {
  let s = Array.isArray(value) ? value.join(" | ") : String(value ?? "");
  // Neutralize spreadsheet formula injection.
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(bp: VideoBlueprint): string {
  const rows = bp.segments.map((seg) => CSV_COLUMNS.map((c) => csvCell(seg[c])).join(","));
  return [CSV_COLUMNS.join(","), ...rows].join("\n") + "\n";
}

export function toMarkdown(bp: VideoBlueprint): string {
  const s = bp.settings;
  const out: string[] = [
    `# ${bp.title}`,
    "",
    `**Tone:** ${bp.overallTone || "—"}  `,
    `**Runtime:** ${bp.totalDurationSec}s · ${bp.segments.length} segments · ${s.fps} fps · ${s.aspectRatio} · ${s.platform}  `,
    `**Blueprint:** \`${bp.id}\` rev ${bp.revision}${bp.sourceMedia ? `  \n**Source footage:** ${bp.sourceMedia.name}${bp.sourceMedia.url ? ` (${bp.sourceMedia.url})` : ""}` : ""}`,
    "",
  ];
  if (bp.qa.length) {
    out.push("## QA", "", ...bp.qa.map((q) => `- **${q.level.toUpperCase()}** \`${q.code}\`${q.segmentId ? ` (${q.segmentId})` : ""}: ${q.message}`), "");
  }
  out.push("## Shot list", "");
  bp.segments.forEach((seg, i) => {
    out.push(
      `### ${i + 1}. ${seg.timestamp} → ${seg.endTimestamp} (${seg.durationSec}s)${seg.isHook ? " — HOOK" : ""}`,
      "",
      `> ${seg.segment}`,
      "",
      ...(seg.sourceInSec !== null ? [`- **A-roll source:** ${seg.sourceInSec}s → ${seg.sourceOutSec}s${seg.broll ? " (B-roll over)" : " (keep on camera)"}`] : []),
      `- **Visual:** ${seg.visualConcept}`,
      `- **Shot:** ${seg.shotType}, ${seg.cameraMovement} · **Transition:** ${seg.transition}`,
      ...(seg.onScreenText ? [`- **On-screen text:** ${seg.onScreenText}`] : []),
      `- **Stock:** ${seg.stockQuery.join(", ")} — [Pexels](${seg.searchLinks.pexels}) · [YouTube](${seg.searchLinks.youtube}) · [Pixabay](${seg.searchLinks.pixabay})`,
      ...(seg.memeReference ? [`- **Meme:** ${seg.memeReference} — [TikTok](${seg.searchLinks.tiktok}) · [Giphy](${seg.searchLinks.giphy})`] : []),
      ...(seg.audioVibe || seg.sfx ? [`- **Audio:** ${[seg.audioVibe, seg.sfx].filter(Boolean).join(" · ")}`] : []),
      `- **Generate (${s.generativeModel}):** ${seg.generationPrompt}`,
      "",
    );
  });
  return out.join("\n");
}

/**
 * One JSON object per line, ready to feed a batch text-to-video job. Only
 * segments that need a visual are listed (with A-roll, those with broll=true).
 * `outputFile` matches the placeholder media in the EDL/XML/FCPXML/OTIO
 * exports so generated clips relink automatically.
 */
export function toGenerationJsonl(bp: VideoBlueprint, opts: NleExportOptions = {}): string {
  const { width, height } = frameSize(bp.settings.aspectRatio);
  return (
    brollSegments(bp)
      .map((seg) =>
        JSON.stringify({
          blueprintId: bp.id,
          segmentId: seg.id,
          index: seg.index,
          model: bp.settings.generativeModel,
          prompt: seg.generationPrompt,
          negativePrompt: seg.negativePrompt,
          durationSec: seg.durationSec,
          // Most generators only accept whole-second clips; round up and trim in the edit.
          requestedDurationSec: Math.ceil(seg.durationSec),
          aspectRatio: bp.settings.aspectRatio,
          width,
          height,
          fps: bp.settings.fps,
          outputFile: mediaFileName(seg, opts),
          timelineStartSec: seg.startSec,
          narration: seg.segment,
        }),
      )
      .join("\n") + "\n"
  );
}
