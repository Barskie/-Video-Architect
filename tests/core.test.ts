import { describe, expect, it } from "vitest";
import {
  applySegmentOperation,
  buildBlueprint,
  exportBlueprint,
  frameRate,
  framesToRational,
  framesToTimecode,
  heuristicDraft,
  resolveSettings,
  retimeBlueprint,
  timecodeToFrames,
  toCsv,
  toFcp7Xml,
  EXPORT_FORMATS,
} from "../src/core";

const draft = {
  title: 'Rock & Roll <Edit> "Test"',
  overallTone: "punchy",
  segments: [
    { segment: "Stop scrolling right now." },
    { segment: "Every editor wastes hours hunting for the perfect b-roll clip every single day of the week." },
    { segment: "=HYPERLINK(\"evil\")", durationSec: 2.5 },
  ],
};

describe("timecode", () => {
  it("handles integer and NTSC rates", () => {
    const r24 = frameRate(24);
    expect(framesToTimecode(24 * 61 + 5, r24)).toBe("00:01:01:05");
    expect(timecodeToFrames("00:01:01:05", r24)).toBe(24 * 61 + 5);
    const r2997 = frameRate(29.97);
    expect(r2997.ntsc).toBe(true);
    expect(r2997.timebase).toBe(30);
    expect(framesToRational(1, frameRate(23.976))).toBe("1001/24000s");
    expect(framesToRational(48, r24)).toBe("2s");
  });
});

describe("buildBlueprint", () => {
  const bp = buildBlueprint(draft, { fps: 24 }, { source: "agent" });

  it("lays segments out contiguously on frame boundaries", () => {
    expect(bp.segments[0].startFrame).toBe(0);
    bp.segments.forEach((s, i) => {
      if (i > 0) expect(s.startFrame).toBe(bp.segments[i - 1].endFrame);
      expect(s.durationFrames).toBe(s.endFrame - s.startFrame);
    });
    expect(bp.totalFrames).toBe(bp.segments.at(-1)!.endFrame);
  });

  it("enforces the minimum segment length and honours locked durations", () => {
    expect(bp.segments[0].durationSec).toBe(2); // 4 words < 2s minimum
    expect(bp.segments[2].durationSec).toBe(2.5);
    expect(bp.segments[2].durationLocked).toBe(true);
  });

  it("flags long segments and fills defaults", () => {
    expect(bp.qa.some((q) => q.code === "SEGMENT_TOO_LONG" && q.segmentId === "seg_002")).toBe(true);
    expect(bp.segments[0].isHook).toBe(true);
    expect(bp.segments[1].generationPrompt.length).toBeGreaterThan(20);
    expect(bp.segments[1].searchLinks.pexels).toMatch(/^https:\/\/www\.pexels\.com\/search\/videos\//);
  });

  it("fits to a target duration", () => {
    const fitted = buildBlueprint(draft, { fps: 24, targetDurationSec: 12 }, { source: "agent" });
    expect(Math.abs(fitted.totalDurationSec - 12)).toBeLessThan(0.1);
    expect(fitted.segments[2].durationSec).toBe(2.5);
  });

  it("rejects unsupported settings", () => {
    expect(() => resolveSettings({ fps: 13 })).toThrow();
    expect(() => resolveSettings({ segmentMinSec: 5, segmentMaxSec: 3 })).toThrow();
  });
});

describe("segment operations", () => {
  const bp = buildBlueprint(draft, { fps: 25 }, { source: "agent" });

  it("splits, keeps ids stable and bumps revision", () => {
    const next = applySegmentOperation(bp, { op: "split", segmentId: "seg_002", atText: "hunting" });
    expect(next.segments).toHaveLength(4);
    expect(next.segments[1].id).toBe("seg_002");
    expect(next.segments[2].segment.startsWith("hunting")).toBe(true);
    expect(next.revision).toBe(bp.revision + 1);
  });

  it("locks and unlocks durations", () => {
    const locked = applySegmentOperation(bp, { op: "update", segmentId: "seg_001", patch: { durationSec: 1.2 } });
    expect(locked.segments[0].durationSec).toBe(1.2);
    const unlocked = applySegmentOperation(locked, { op: "update", segmentId: "seg_001", patch: { durationSec: null } });
    expect(unlocked.segments[0].durationLocked).toBe(false);
  });

  it("moves, inserts and deletes", () => {
    let next = applySegmentOperation(bp, { op: "move", segmentId: "seg_003", toIndex: 0 });
    expect(next.segments[0].id).toBe("seg_003");
    expect(next.segments[0].isHook).toBe(true);
    next = applySegmentOperation(next, { op: "insert", afterSegmentId: "seg_003", segment: { segment: "New beat." } });
    expect(next.segments[1].segment).toBe("New beat.");
    next = applySegmentOperation(next, { op: "delete", segmentId: "seg_001" });
    expect(next.segments.map((s) => s.id)).not.toContain("seg_001");
    expect(() => applySegmentOperation(bp, { op: "delete", segmentId: "nope" })).toThrow(/not found/);
  });

  it("retimes while preserving ids and locks", () => {
    const re = retimeBlueprint(bp, { fps: 59.94, aspectRatio: "9:16" });
    expect(re.segments.map((s) => s.id)).toEqual(bp.segments.map((s) => s.id));
    expect(re.settings.fps).toBe(59.94);
    expect(re.segments[2].durationLocked).toBe(true);
  });
});

describe("heuristic planner", () => {
  it("covers the whole script and respects the hook window", () => {
    const settings = resolveSettings({});
    const script =
      "You have three seconds. That is all the time you get before someone scrolls past, so the opening frame has to do the heavy lifting, every single time.";
    const d = heuristicDraft(script, settings);
    expect(d.segments.map((s) => s.segment).join(" ")).toBe(script);
    const bp = buildBlueprint(d, settings, { source: "heuristic" });
    expect(bp.segments[0].endSec).toBeLessThanOrEqual(settings.hookMaxSec);
  });
});

describe("exporters", () => {
  const bp = buildBlueprint(draft, { fps: 29.97, aspectRatio: "9:16" }, { source: "agent" });

  it("produces every format", () => {
    for (const f of EXPORT_FORMATS) {
      const out = exportBlueprint(bp, f);
      expect(out.content.length).toBeGreaterThan(10);
      expect(out.filename).toMatch(/^[\w-]+\.\w+$/);
    }
  });

  it("escapes XML", () => {
    const xml = toFcp7Xml(bp);
    expect(xml).toContain("Rock &amp; Roll &lt;Edit&gt; &quot;Test&quot;");
    expect(xml).toContain("<ntsc>TRUE</ntsc>");
    expect(xml).toContain("<width>1080</width><height>1920</height>");
  });

  it("neutralises CSV formula injection", () => {
    expect(toCsv(bp)).toContain(`"'=HYPERLINK(""evil"")"`);
  });

  it("emits valid OTIO and JSONL", () => {
    const otio = JSON.parse(exportBlueprint(bp, "otio").content);
    expect(otio.OTIO_SCHEMA).toBe("Timeline.1");
    expect(otio.tracks.children[0].children).toHaveLength(3);
    const lines = exportBlueprint(bp, "generation_jsonl", { mediaExtension: "mov" }).content.trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0]).outputFile).toBe("seg_001.mov");
  });
});

describe("settings", () => {
  it("defaults vertical platforms to 9:16 unless an aspect ratio is given", () => {
    expect(resolveSettings({ platform: "tiktok" }).aspectRatio).toBe("9:16");
    expect(resolveSettings({ platform: "instagram_reels" }).aspectRatio).toBe("9:16");
    expect(resolveSettings({ platform: "youtube_shorts" }).aspectRatio).toBe("9:16");
    expect(resolveSettings({ platform: "tiktok", aspectRatio: "1:1" }).aspectRatio).toBe("1:1");
    expect(resolveSettings({ platform: "youtube" }).aspectRatio).toBe("16:9");
    expect(resolveSettings({}).aspectRatio).toBe("16:9");
  });
});
