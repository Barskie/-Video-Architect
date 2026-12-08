/** Exporters for non-linear editors: CMX3600 EDL, FCP7 XML (xmeml), FCPXML, OpenTimelineIO. */
import type { AssetSegment, VideoBlueprint } from "../schema";
import { frameRate, framesToRational, framesToTimecode, type FrameRate } from "../timecode";

export interface NleExportOptions {
  /** Prefix for placeholder media paths, e.g. "/Volumes/Media/project/" or "https://cdn/x/". */
  mediaPathPrefix?: string;
  /** Extension for placeholder media files. */
  mediaExtension?: string;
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

function mediaUrl(seg: AssetSegment, opts: NleExportOptions): string {
  const prefix = opts.mediaPathPrefix ?? "";
  const name = mediaFileName(seg, opts);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(prefix)) return prefix.replace(/\/?$/, "/") + encodeURIComponent(name);
  const path = (prefix ? prefix.replace(/\/?$/, "/") : "/") + name;
  return "file://" + encodeURI(path.startsWith("/") ? path : "/" + path);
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

export function toEDL(bp: VideoBlueprint, opts: NleExportOptions = {}): string {
  const rate = frameRate(bp.settings.fps);
  const lines: string[] = [`TITLE: ${edlText(bp.title, 70) || "UNTITLED"}`, "FCM: NON-DROP FRAME", ""];
  bp.segments.forEach((seg, i) => {
    const event = (i + 1).toString().padStart(3, "0");
    const reel = `AX`.padEnd(8, " ");
    const srcIn = framesToTimecode(0, rate);
    const srcOut = framesToTimecode(seg.durationFrames, rate);
    const recIn = framesToTimecode(seg.startFrame, rate);
    const recOut = framesToTimecode(seg.endFrame, rate);
    lines.push(`${event}  ${reel} V     C        ${srcIn} ${srcOut} ${recIn} ${recOut}`);
    lines.push(`* FROM CLIP NAME: ${mediaFileName(seg, opts)}`);
    lines.push(`* SEGMENT ID: ${seg.id}${seg.isHook ? " (HOOK)" : ""}`);
    lines.push(`* COMMENT: ${edlText(seg.visualConcept, 120)}`);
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
  const clips = bp.segments
    .map((seg, i) => {
      const n = i + 1;
      const name = escapeXml(`${seg.id} - ${seg.primarySubject}`.slice(0, 60));
      return `          <clipitem id="clipitem-${n}">
            <name>${name}</name>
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
              <media><video><samplecharacteristics>${r}<width>${width}</width><height>${height}</height></samplecharacteristics></video></media>
            </file>
            <marker>
              <name>${escapeXml(seg.isHook ? "HOOK" : seg.id)}</name>
              <comment>${escapeXml(seg.visualConcept)}</comment>
              <in>0</in>
              <out>-1</out>
            </marker>
          </clipitem>`;
    })
    .join("\n");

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
        <track>
${clips}
        </track>
      </video>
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
  const assets = bp.segments
    .map(
      (seg, i) =>
        `    <asset id="a${i + 1}" name="${escapeXml(seg.id)}" start="0s" duration="${framesToRational(seg.durationFrames, rate)}" hasVideo="1" format="r1">
      <media-rep kind="original-media" src="${escapeXml(mediaUrl(seg, opts))}"/>
    </asset>`,
    )
    .join("\n");
  const clips = bp.segments
    .map((seg, i) => {
      const keyword = seg.isHook ? `\n            <keyword start="0s" duration="${framesToRational(seg.durationFrames, rate)}" value="Hook"/>` : "";
      return `          <asset-clip ref="a${i + 1}" name="${escapeXml(`${seg.id} - ${seg.primarySubject}`)}" offset="${framesToRational(seg.startFrame, rate)}" start="0s" duration="${framesToRational(seg.durationFrames, rate)}">
            <note>${escapeXml(seg.segment)}</note>
            <marker start="0s" duration="${fd}" value="${escapeXml(seg.visualConcept.slice(0, 200))}" note="${escapeXml(seg.generationPrompt.slice(0, 1000))}"/>${keyword}
          </asset-clip>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.10">
  <resources>
    <format id="r1" frameDuration="${fd}" width="${width}" height="${height}" colorSpace="1-1-1 (Rec. 709)"/>
${assets}
  </resources>
  <library>
    <event name="${escapeXml(bp.title)}">
      <project name="${escapeXml(bp.title)}">
        <sequence format="r1" duration="${framesToRational(bp.totalFrames, rate)}" tcStart="0s" tcFormat="NDF">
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

  const clip = (seg: AssetSegment) => ({
    OTIO_SCHEMA: "Clip.2",
    name: seg.id,
    source_range: range(0, seg.durationFrames),
    media_references: {
      DEFAULT_MEDIA: {
        OTIO_SCHEMA: "ExternalReference.1",
        name: mediaFileName(seg, opts),
        target_url: opts.mediaPathPrefix ? mediaUrl(seg, opts) : mediaFileName(seg, opts),
        available_range: null,
        metadata: {},
      },
    },
    active_media_reference_key: "DEFAULT_MEDIA",
    effects: [],
    markers: seg.isHook
      ? [
          {
            OTIO_SCHEMA: "Marker.2",
            name: "HOOK",
            color: "GREEN",
            marked_range: range(0, 0),
            comment: seg.visualConcept,
            metadata: {},
          },
        ]
      : [],
    enabled: true,
    metadata: {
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
        searchLinks: seg.searchLinks,
      },
    },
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
      children: [track("V1 - Visuals", "Video", bp.segments.map(clip))],
    },
  };
  return JSON.stringify(timeline, null, 2);
}
