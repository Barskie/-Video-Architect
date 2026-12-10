import fs from "node:fs";
import path from "node:path";
import { EXPORT_FORMATS, exportBlueprint, type ExportFormat, type NleExportOptions, type VideoBlueprint, type VideoBreakdown, type VideoReview } from "../src/core";

/** Stable file names for a blueprint bundle on disk (used by the CLI and the git inbox). */
export const BUNDLE_FILES: Record<ExportFormat, string> = {
  json: "blueprint.json",
  edl: "timeline.edl",
  fcp7xml: "timeline.xml",
  fcpxml: "timeline.fcpxml",
  otio: "timeline.otio",
  srt: "captions.srt",
  vtt: "captions.vtt",
  csv: "shotlist.csv",
  markdown: "shotlist.md",
  generation_jsonl: "generation.jsonl",
};

export function writeBlueprintBundle(bp: VideoBlueprint, dir: string, opts: NleExportOptions = {}): string[] {
  fs.mkdirSync(dir, { recursive: true });
  return EXPORT_FORMATS.map((format) => {
    const file = path.join(dir, BUNDLE_FILES[format]);
    fs.writeFileSync(file, exportBlueprint(bp, format, opts).content);
    return file;
  });
}

const t = (sec: number) => {
  const m = Math.floor(sec / 60);
  const s = (sec - m * 60).toFixed(1).padStart(4, "0");
  return `${m}:${s}`;
};

export function reviewToMarkdown(review: VideoReview, title = "Cut review"): string {
  const out = [
    `# ${title}`,
    "",
    `**Overall:** ${review.overallScore}/10 · **Hook:** ${review.hook.score}/10 (ends ${t(review.hook.endsAtSec)}) · **Avg shot:** ${review.pacing.averageShotSec}s`,
    "",
    review.summary,
    "",
    "## Hook",
    `- Technique: ${review.hook.technique}`,
    `- ${review.hook.notes}`,
    "",
    "## Pacing",
    review.pacing.notes,
    "",
    "## Issues",
    "",
    "| At | Severity | Category | Issue | Fix |",
    "|---|---|---|---|---|",
    ...review.issues.map(
      (i) => `| ${t(i.atSec)}${i.endSec ? `–${t(i.endSec)}` : ""} | ${i.severity} | ${i.category} | ${cell(i.note)} | ${cell(i.fix)} |`,
    ),
    "",
    "## Strengths",
    ...review.strengths.map((s) => `- ${s}`),
    "",
  ];
  return out.join("\n");
}

export function breakdownToMarkdown(b: VideoBreakdown, title = "Video breakdown"): string {
  return [
    `# ${title}`,
    "",
    `**Duration:** ${b.durationSec}s · **Shots:** ${b.shots.length} · **Avg shot:** ${b.averageShotSec}s · **Hook ends:** ${t(b.hook.endsAtSec)}`,
    "",
    b.summary,
    "",
    "## Hook",
    `- Technique: ${b.hook.technique}`,
    `- Why it works: ${b.hook.whyItWorks}`,
    "",
    "## Shots",
    "",
    "| In | Out | Shot | What's on screen | Text | Audio |",
    "|---|---|---|---|---|---|",
    ...b.shots.map((s) => `| ${t(s.startSec)} | ${t(s.endSec)} | ${cell(s.shotType)} | ${cell(s.description)} | ${cell(s.onScreenText)} | ${cell(s.audio)} |`),
    "",
    "## Style notes",
    ...b.styleNotes.map((s) => `- ${s}`),
    "",
    "## How to replicate",
    ...b.replicationTips.map((s) => `- ${s}`),
    "",
  ].join("\n");
}

function cell(s: string): string {
  return (s || "").replace(/\|/g, "\\|").replace(/\s+/g, " ");
}
