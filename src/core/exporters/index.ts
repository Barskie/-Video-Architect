import type { ExportFormat, VideoBlueprint } from "../schema";
import { toEDL, toFcp7Xml, toFcpxml, toOtio, type NleExportOptions } from "./nle";
import { toCsv, toGenerationJsonl, toMarkdown, toSrt, toVtt } from "./text";

export * from "./nle";
export * from "./text";

export interface ExportResult {
  format: ExportFormat;
  filename: string;
  mimeType: string;
  content: string;
}

export const EXPORT_FORMAT_INFO: Record<ExportFormat, { ext: string; mimeType: string; label: string; description: string }> = {
  json: { ext: "json", mimeType: "application/json", label: "JSON", description: "Full blueprint (schemaVersion 2) — lossless, re-importable." },
  edl: { ext: "edl", mimeType: "text/plain", label: "EDL", description: "CMX3600 edit decision list (Premiere, Resolve, Avid)." },
  fcp7xml: { ext: "xml", mimeType: "application/xml", label: "FCP7 XML", description: "Final Cut Pro 7 xmeml — Premiere Pro & DaVinci Resolve." },
  fcpxml: { ext: "fcpxml", mimeType: "application/xml", label: "FCPXML", description: "FCPXML 1.10 — Final Cut Pro, Resolve." },
  otio: { ext: "otio", mimeType: "application/json", label: "OTIO", description: "OpenTimelineIO with full per-clip metadata." },
  srt: { ext: "srt", mimeType: "application/x-subrip", label: "SRT", description: "Captions timed to each segment." },
  vtt: { ext: "vtt", mimeType: "text/vtt", label: "WebVTT", description: "Web captions timed to each segment." },
  csv: { ext: "csv", mimeType: "text/csv", label: "CSV", description: "Shot list for spreadsheets / production tracking." },
  markdown: { ext: "md", mimeType: "text/markdown", label: "Markdown", description: "Human-readable shot list with search links." },
  generation_jsonl: {
    ext: "jsonl",
    mimeType: "application/x-ndjson",
    label: "Gen JSONL",
    description: "One text-to-video job per line; output filenames match timeline placeholders.",
  },
};

export function exportBlueprint(bp: VideoBlueprint, format: ExportFormat, opts: NleExportOptions = {}): ExportResult {
  const info = EXPORT_FORMAT_INFO[format];
  if (!info) throw new Error(`Unsupported export format: ${format}`);
  const content = (() => {
    switch (format) {
      case "json":
        return JSON.stringify(bp, null, 2);
      case "edl":
        return toEDL(bp, opts);
      case "fcp7xml":
        return toFcp7Xml(bp, opts);
      case "fcpxml":
        return toFcpxml(bp, opts);
      case "otio":
        return toOtio(bp, opts);
      case "srt":
        return toSrt(bp);
      case "vtt":
        return toVtt(bp);
      case "csv":
        return toCsv(bp);
      case "markdown":
        return toMarkdown(bp);
      case "generation_jsonl":
        return toGenerationJsonl(bp, opts);
    }
  })();
  return { format, filename: `${safeFileName(bp.title)}.${info.ext}`, mimeType: info.mimeType, content };
}

export function safeFileName(title: string): string {
  return (
    title
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/\s+/g, "_")
      .slice(0, 80) || "blueprint"
  );
}
