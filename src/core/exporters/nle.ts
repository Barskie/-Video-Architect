/**
 * Exporters for non-linear editors: CMX3600 EDL, FCP7 XML (xmeml), FCPXML, OpenTimelineIO.
 *
 * Two kinds of media are referenced:
 *  - B-roll placeholders `<segmentId>.<ext>` — one per segment that needs a
 *    visual, so generated/stock clips saved under that name relink automatically.
 *  - A-roll (when the blueprint was planned from footage with Gemini): the
 *    original source file, cut at each segment's sourceIn/sourceOut.
 */
import type { AssetSegment, VideoBlueprint } from "../schema";
import { frameRate, framesToRational, framesToTimecode, secondsToFrames, type FrameRate } from "../timecode";

export interface NleExportOptions {
  /** Prefix for media paths, e.g. "/Volumes/Media/project/" or "https://cdn/x/". */
  mediaPathPrefix?: string;
  /** Extension for placeholder B-roll files. */
  mediaExtension?: string;
  /** Override the A-roll source file name/path (defaults to blueprint.sourceMedia.name). */
  sourceMediaName?: string;
}

export function frameSize(aspect: VideoBlueprint["settings"]["aspectRatio"]): { width: number; height: number } {
  switch (aspect) {
    case "9:16":
      return { width: 1080, height: 1920 };
    case "1:1":
      return { width: 1080, height: 1080 };
    case "4:5":
      return { width: 1080, height: 1350 };
    case "21:9":
      return { width: 2560, height: 1080 };
    default:
      return { width: 1920, height: 1080 };
  }
}

export function mediaFileName(seg: AssetSegment, opts: NleExportOptions = {}): string {
  return `${seg.id}.${(opts.mediaExtension ?? "mp4").replace(/^\./, "")}`;
}

export function hasAroll(bp: VideoBlueprint): boolean {
  return Boolean(bp.sourceMedia) && bp.segments.some((s) => s.sourceInSec !== null);
}

/** Segments that need a B-roll visual on top (all of them when there is no A-roll). */
export function brollSegments(bp: VideoBlueprint): AssetSegment[] {
  return hasAroll(bp) ? bp.segments.filter((s) => s.broll) : bp.segments;
}

function sourceName(bp: VideoBlueprint, opts: NleExportOptions): string {
  return opts.sourceMediaName ?? bp.sourceMedia?.name ?? "source.mp4";
}

function urlFor(name: string, opts: NleExportOptions): string {
  const prefix = opts.mediaPathPrefix ?? "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(name)) return name;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(prefix)) return prefix.replace(/\/?$/, "/") + encodeURIComponent(name);
  const path = name.startsWith("/") ? name : (prefix ? prefix.replace(/\/?$/, "/") : "/") + name;
  return "file://" + encodeURI(path.startsWith("/") ? path : "/" + path);
}

function mediaUrl(seg: AssetSegment, opts: NleExportOptions): string {
  return urlFor(mediaFileName(seg, opts), opts);
}

/** Source in/out in frames at the timeline rate; out is in + timeline duration so lengths match exactly. */
function sourceFrames(seg: AssetSegment, rate: FrameRate): { in: number; out: number } {
  const inF = secondsToFrames(seg.sourceInSec ?? 0, rate);
  return { in: inF, out: inF + seg.durationFrames };
}

function sourceDurationFrames(bp: VideoBlueprint, rate: FrameRate): number {
  const maxOut = Math.max(0, ...bp.segments.map((s) => sourceFrames(s, rate).out));
  const declared = bp.sourceMedia?.durationSec ? secondsToFrames(bp.sourceMedia.durationSec, rate) : 0;
  return Math.max(maxOut, declared);
}

export function escapeXml(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** EDL fields must be single-line ASCII. */
function edlText(value: string, max: number): string {
  return value
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

// ---------------------------------------------------------------- EDL ---

/**
 * Single-track CMX3600. With A-roll this is the rough cut of the source
 * footage (B-roll ideas in comments); otherwise the B-roll placeholder track.
 */
export function toEDL(bp: VideoBlueprint, opts: NleExportOptions = {}): string {
  const rate = frameRate(bp.settings.fps);
  const aroll = hasAroll(bp);
  const lines: string[] = [`TITLE: ${edlText(bp.title, 70) || "UNTITLED"}`, "FCM: NON-DROP FRAME", ""];
  bp.segments.forEach((seg, i) => {
    const event = (i + 1).toString().padStart(3, "0");
    const useSource = aroll && seg.sourceInSec !== null;
    const src = useSource ? sourceFrames(seg, rate) : { in: 0, out: seg.durationFrames };
    const reel = (useSource ? "AROLL" : "AX").padEnd(8, " ");
    lines.push(
      `${event}  ${reel} V     C        ${framesToTimecode(src.in, rate)} ${framesToTimecode(src.out, rate)} ${framesToTimecode(seg.startFrame, rate)} ${framesToTimecode(seg.endFrame, rate)}`,
    );
    lines.push(`* FROM CLIP NAME: ${edlText(useSource ? sourceName(bp, opts) : mediaFileName(seg, opts), 120)}`);
    lines.push(`* SEGMENT ID: ${seg.id}${seg.isHook ? " (HOOK)" : ""}`);
    if (useSource && seg.broll) lines.push(`* BROLL: ${mediaFileName(seg, opts)} - ${edlText(seg.visualConcept, 100)}`);
    else lines.push(`* COMMENT: ${edlText(seg.visualConcept, 120)}`);
    if (seg.onScreenText) lines.push(`* TEXT: ${edlText(seg.onScreenText, 120)}`);
    lines.push("");
  });
  return lines.join("\n");
}

// ---------------------------------------------------------- FCP7 XML ---

function xmemlRate(rate: FrameRate): string {
  return `<rate><timebase>${rate.timebase}</timebase><ntsc>${rate.ntsc ? "TRUE" : "FALSE"}</ntsc></rate>`;
}

export function toFcp7Xml(bp: VideoBlueprint, opts: NleExportOptions = {}): string {
  const rate = frameRate(bp.settings.fps);
  const { width, height } = frameSize(bp.settings.aspectRatio);
  const r = xmemlRate(rate);
  const video = `<samplecharacteristics>${r}<width>${width}</width><height>${height}</height></samplecharacteristics>`;
  const marker = (seg: AssetSegment) => `
            <marker>
              <name>${escapeXml(seg.isHook ? `HOOK ${seg.id}` : seg.id)}</name>
              <comment>${escapeXml(seg.visualConcept)}</comment>
              <in>0</in>
              <out>-1</out>
            </marker>`;

  // A-roll (V1 + A1/A2), one shared source file.
  let arollVideo = "";
  let arollAudio = "";
  if (hasAroll(bp)) {
    const srcName = sourceName(bp, opts);
    const srcDur = sourceDurationFrames(bp, rate);
    const fileDef = `<file id="file-aroll">
              <name>${escapeXml(srcName.split("/").pop() || srcName)}</name>
              <pathurl>${escapeXml(urlFor(srcName, opts))}</pathurl>
              ${r}
              <duration>${srcDur}</duration>
              <media><video>${video}</video><audio><channelcount>2</channelcount></audio></media>
            </file>`;
    let first = true;
    const clip = (seg: AssetSegment, kind: "video" | "audio", track: number) => {
      const src = sourceFrames(seg, rate);
      const file = first ? fileDef : `<file id="file-aroll"/>`;
      first = false;
      return `          <clipitem id="aroll-${kind}${track}-${seg.index + 1}">
            <name>${escapeXml(`${seg.id} A-roll`)}</name>
            <enabled>TRUE</enabled>
            <duration>${srcDur}</duration>
            ${r}
            <start>${seg.startFrame}</start>
            <end>${seg.endFrame}</end>
            <in>${src.in}</in>
            <out>${src.out}</out>
            ${file}${kind === "audio" ? `\n            <sourcetrack><mediatype>audio</mediatype><trackindex>${track}</trackindex></sourcetrack>` : marker(seg)}
          </clipitem>`;
    };
    const withSource = bp.segments.filter((s) => s.sourceInSec !== null);
    arollVideo = `        <track>\n${withSource.map((s) => clip(s, "video", 1)).join("\n")}\n        </track>`;
    arollAudio = [1, 2]
      .map((t) => `        <track>\n${withSource.map((s) => clip(s, "audio", t)).join("\n")}\n        </track>`)
      .join("\n");
  }

  // B-roll placeholders (V2 when A-roll exists, else V1).
  const broll = brollSegments(bp)
    .map((seg) => {
      const n = seg.index + 1;
      return `          <clipitem id="broll-${n}">
            <name>${escapeXml(`${seg.id} - ${seg.primarySubject}`.slice(0, 60))}</name>
            <enabled>TRUE</enabled>
            <duration>${seg.durationFrames}</duration>
            ${r}
            <start>${seg.startFrame}</start>
            <end>${seg.endFrame}</end>
            <in>0</in>
            <out>${seg.durationFrames}</out>
            <file id="file-${n}">
              <name>${escapeXml(mediaFileName(seg, opts))}</name>
              <pathurl>${escapeXml(mediaUrl(seg, opts))}</pathurl>
              ${r}
              <duration>${seg.durationFrames}</duration>
              <media><video>${video}</video></media>
            </file>${hasAroll(bp) ? "" : marker(seg)}
          </clipitem>`;
    })
    .join("\n");
  const brollTrack = `        <track>\n${broll}\n        </track>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmeml>
<xmeml version="5">
  <sequence id="sequence-1">
    <name>${escapeXml(bp.title)}</name>
    <duration>${bp.totalFrames}</duration>
    ${r}
    <timecode>${r}<string>${framesToTimecode(0, rate)}</string><frame>0</frame><displayformat>NDF</displayformat></timecode>
    <media>
      <video>
        <format><samplecharacteristics>${r}<width>${width}</width><height>${height}</height><pixelaspectratio>square</pixelaspectratio></samplecharacteristics></format>
${[arollVideo, brollTrack].filter(Boolean).join("\n")}
      </video>${arollAudio ? `\n      <audio>\n${arollAudio}\n      </audio>` : ""}
    </media>
  </sequence>
</xmeml>
`;
}

// ------------------------------------------------------------ FCPXML ---

export function toFcpxml(bp: VideoBlueprint, opts: NleExportOptions = {}): string {
  const rate = frameRate(bp.settings.fps);
  const { width, height } = frameSize(bp.settings.aspectRatio);
  const fd = framesToRational(1, rate);
  const rt = (frames: number) => framesToRational(frames, rate);
  const aroll = hasAroll(bp);
  const brollIds = new Set(brollSegments(bp).map((s) => s.id));

  const assets: string[] = [];
  if (aroll) {
    assets.push(`    <asset id="aroll" name="${escapeXml(sourceName(bp, opts))}" start="0s" duration="${rt(sourceDurationFrames(bp, rate))}" hasVideo="1" hasAudio="1" audioSources="1" audioChannels="2" format="r1">
      <media-rep kind="original-media" src="${escapeXml(urlFor(sourceName(bp, opts), opts))}"/>
    </asset>`);
  }
  bp.segments.forEach((seg) => {
    if (!brollIds.has(seg.id)) return;
    assets.push(`    <asset id="b${seg.index + 1}" name="${escapeXml(seg.id)}" start="0s" duration="${rt(seg.durationFrames)}" hasVideo="1" format="r1">
      <media-rep kind="original-media" src="${escapeXml(mediaUrl(seg, opts))}"/>
    </asset>`);
  });

  const meta = (seg: AssetSegment, start: string) => {
    const keyword = seg.isHook ? `\n            <keyword start="${start}" duration="${rt(seg.durationFrames)}" value="Hook"/>` : "";
    return `\n            <marker start="${start}" duration="${fd}" value="${escapeXml(seg.visualConcept.slice(0, 200))}" note="${escapeXml(seg.generationPrompt.slice(0, 1000))}"/>${keyword}`;
  };

  const clips = bp.segments
    .map((seg) => {
      const name = escapeXml(`${seg.id} - ${seg.primarySubject}`);
      const brollClip = (offset: string, lane: string) =>
        `<asset-clip ref="b${seg.index + 1}"${lane} name="${name}" offset="${offset}" start="0s" duration="${rt(seg.durationFrames)}"/>`;
      if (aroll && seg.sourceInSec !== null) {
        const src = sourceFrames(seg, rate);
        const connected = brollIds.has(seg.id) ? `\n            ${brollClip(rt(src.in), ` lane="1"`)}` : "";
        return `          <asset-clip ref="aroll" name="${name}" offset="${rt(seg.startFrame)}" start="${rt(src.in)}" duration="${rt(seg.durationFrames)}">
            <note>${escapeXml(seg.segment)}</note>${meta(seg, rt(src.in))}${connected}
          </asset-clip>`;
      }
      if (!brollIds.has(seg.id)) {
        return `          <gap name="${name}" offset="${rt(seg.startFrame)}" duration="${rt(seg.durationFrames)}"/>`;
      }
      return `          <asset-clip ref="b${seg.index + 1}" name="${name}" offset="${rt(seg.startFrame)}" start="0s" duration="${rt(seg.durationFrames)}">
            <note>${escapeXml(seg.segment)}</note>${meta(seg, "0s")}
          </asset-clip>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.10">
  <resources>
    <format id="r1" frameDuration="${fd}" width="${width}" height="${height}" colorSpace="1-1-1 (Rec. 709)"/>
${assets.join("\n")}
  </resources>
  <library>
    <event name="${escapeXml(bp.title)}">
      <project name="${escapeXml(bp.title)}">
        <sequence format="r1" duration="${rt(bp.totalFrames)}" tcStart="0s" tcFormat="NDF">
          <spine>
${clips}
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;
}

// --------------------------------------------------- OpenTimelineIO ---

export function toOtio(bp: VideoBlueprint, opts: NleExportOptions = {}): string {
  const rate = frameRate(bp.settings.fps);
  const rt = (value: number) => ({ OTIO_SCHEMA: "RationalTime.1", rate: rate.fps, value });
  const range = (start: number, duration: number) => ({
    OTIO_SCHEMA: "TimeRange.1",
    start_time: rt(start),
    duration: rt(duration),
  });
  const ref = (name: string, target: string) => ({
    DEFAULT_MEDIA: {
      OTIO_SCHEMA: "ExternalReference.1",
      name,
      target_url: target,
      available_range: null,
      metadata: {},
    },
  });
  const segMeta = (seg: AssetSegment) => ({
    video_architect: {
      segmentId: seg.id,
      narration: seg.segment,
      visualConcept: seg.visualConcept,
      shotType: seg.shotType,
      cameraMovement: seg.cameraMovement,
      transition: seg.transition,
      onScreenText: seg.onScreenText,
      stockQuery: seg.stockQuery,
      generationPrompt: seg.generationPrompt,
      negativePrompt: seg.negativePrompt,
      audioVibe: seg.audioVibe,
      sfx: seg.sfx,
      broll: seg.broll,
      sourceInSec: seg.sourceInSec,
      sourceOutSec: seg.sourceOutSec,
      searchLinks: seg.searchLinks,
    },
  });
  const hookMarker = (seg: AssetSegment) =>
    seg.isHook
      ? [{ OTIO_SCHEMA: "Marker.2", name: "HOOK", color: "GREEN", marked_range: range(0, 0), comment: seg.visualConcept, metadata: {} }]
      : [];
  const gap = (frames: number) => ({
    OTIO_SCHEMA: "Gap.1",
    name: "",
    source_range: range(0, frames),
    effects: [],
    markers: [],
    enabled: true,
    metadata: {},
  });
  const clipBase = { effects: [], enabled: true, active_media_reference_key: "DEFAULT_MEDIA" };

  const brollClip = (seg: AssetSegment) => ({
    OTIO_SCHEMA: "Clip.2",
    name: seg.id,
    source_range: range(0, seg.durationFrames),
    media_references: ref(mediaFileName(seg, opts), opts.mediaPathPrefix ? mediaUrl(seg, opts) : mediaFileName(seg, opts)),
    markers: hookMarker(seg),
    metadata: segMeta(seg),
    ...clipBase,
  });

  const track = (name: string, kind: "Video" | "Audio", children: unknown[]) => ({
    OTIO_SCHEMA: "Track.1",
    name,
    kind,
    source_range: null,
    effects: [],
    markers: [],
    enabled: true,
    metadata: {},
    children,
  });

  const tracks: unknown[] = [];
  if (hasAroll(bp)) {
    const srcName = sourceName(bp, opts);
    const target = opts.mediaPathPrefix || /^\//.test(srcName) ? urlFor(srcName, opts) : srcName;
    const arollItems = (withMarkers: boolean) =>
      bp.segments.map((seg) =>
        seg.sourceInSec === null
          ? gap(seg.durationFrames)
          : {
              OTIO_SCHEMA: "Clip.2",
              name: `${seg.id} A-roll`,
              source_range: range(sourceFrames(seg, rate).in, seg.durationFrames),
              media_references: ref(srcName, target),
              markers: withMarkers ? hookMarker(seg) : [],
              metadata: withMarkers ? segMeta(seg) : {},
              ...clipBase,
            },
      );
    tracks.push(track("V1 - A-roll", "Video", arollItems(true)));
    tracks.push(track("V2 - B-roll", "Video", bp.segments.map((s) => (s.broll ? brollClip(s) : gap(s.durationFrames)))));
    tracks.push(track("A1 - A-roll audio", "Audio", arollItems(false)));
  } else {
    tracks.push(track("V1 - Visuals", "Video", bp.segments.map(brollClip)));
  }

  const timeline = {
    OTIO_SCHEMA: "Timeline.1",
    name: bp.title,
    global_start_time: rt(0),
    metadata: {
      video_architect: {
        blueprintId: bp.id,
        revision: bp.revision,
        overallTone: bp.overallTone,
        settings: bp.settings,
        sourceMedia: bp.sourceMedia ?? null,
      },
    },
    tracks: {
      OTIO_SCHEMA: "Stack.1",
      name: "tracks",
      source_range: null,
      effects: [],
      markers: [],
      enabled: true,
      metadata: {},
      children: tracks,
    },
  };
  return JSON.stringify(timeline, null, 2);
}
