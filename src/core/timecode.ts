/**
 * Frame-accurate timing helpers. All internal timing is in integer frames;
 * seconds and timecodes are derived from frames so every exporter agrees.
 */

export interface FrameRate {
  /** Actual frames per second, e.g. 23.976 */
  fps: number;
  /** Integer timebase used for timecode labels, e.g. 24 */
  timebase: number;
  /** True for 1000/1001 rates (23.976, 29.97, 59.94) */
  ntsc: boolean;
  /** Exact rational frame duration, numerator/denominator seconds */
  frameDuration: { num: number; den: number };
  /** Exact rate as a rational: rateNum / rateDen */
  rateNum: number;
  rateDen: number;
}

export function frameRate(fps: number): FrameRate {
  const timebase = Math.round(fps);
  const ntsc = Math.abs(fps - timebase) > 0.001;
  if (ntsc) {
    return {
      fps: (timebase * 1000) / 1001,
      timebase,
      ntsc,
      frameDuration: { num: 1001, den: timebase * 1000 },
      rateNum: timebase * 1000,
      rateDen: 1001,
    };
  }
  return {
    fps: timebase,
    timebase,
    ntsc,
    frameDuration: { num: 100, den: timebase * 100 },
    rateNum: timebase,
    rateDen: 1,
  };
}

export function secondsToFrames(seconds: number, rate: FrameRate): number {
  return Math.max(0, Math.round(seconds * rate.fps));
}

export function framesToSeconds(frames: number, rate: FrameRate): number {
  return Math.round(((frames * rate.rateDen) / rate.rateNum) * 1000) / 1000;
}

/** Non-drop-frame SMPTE timecode HH:MM:SS:FF. */
export function framesToTimecode(frames: number, rate: FrameRate): string {
  const tb = rate.timebase;
  const safe = Math.max(0, Math.floor(frames));
  const hh = Math.floor(safe / (tb * 3600));
  const mm = Math.floor((safe % (tb * 3600)) / (tb * 60));
  const ss = Math.floor((safe % (tb * 60)) / tb);
  const ff = safe % tb;
  return [hh, mm, ss, ff].map((v) => v.toString().padStart(2, "0")).join(":");
}

/** Parses HH:MM:SS:FF, HH:MM:SS, MM:SS or plain seconds into frames. */
export function timecodeToFrames(timecode: string, rate: FrameRate): number {
  const trimmed = timecode.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return secondsToFrames(Number(trimmed), rate);
  }
  const parts = trimmed.split(/[:;]/).map(Number);
  if (parts.some((p) => Number.isNaN(p))) return 0;
  const tb = rate.timebase;
  if (parts.length === 4) {
    const [hh, mm, ss, ff] = parts;
    return ((hh * 60 + mm) * 60 + ss) * tb + ff;
  }
  if (parts.length === 3) {
    const [hh, mm, ss] = parts;
    return ((hh * 60 + mm) * 60 + ss) * tb;
  }
  if (parts.length === 2) {
    const [mm, ss] = parts;
    return (mm * 60 + ss) * tb;
  }
  return 0;
}

/** HH:MM:SS,mmm (SRT) or HH:MM:SS.mmm (WebVTT) */
export function secondsToClock(seconds: number, separator: "," | "."): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const hh = Math.floor(totalMs / 3_600_000);
  const mm = Math.floor((totalMs % 3_600_000) / 60_000);
  const ss = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${pad(hh)}:${pad(mm)}:${pad(ss)}${separator}${ms.toString().padStart(3, "0")}`;
}

/** Rational time string for FCPXML, e.g. "3003/24000s". */
export function framesToRational(frames: number, rate: FrameRate): string {
  if (frames === 0) return "0s";
  const num = frames * rate.frameDuration.num;
  const den = rate.frameDuration.den;
  const g = gcd(num, den);
  const n = num / g;
  const d = den / g;
  return d === 1 ? `${n}s` : `${n}/${d}s`;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

function pad(v: number): string {
  return v.toString().padStart(2, "0");
}
