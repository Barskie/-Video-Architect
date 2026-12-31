/**
 * Reads whatever the user has: a plain script, or a transcript with times
 * (SRT, VTT, "[00:12] line", "00:12 - 00:15 line"), and groups timed lines into
 * moments long enough to put B-roll over.
 */
export interface Cue {
  startSec: number;
  endSec: number;
  text: string;
}

const TIME = String.raw`(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?`;
const sec = (h?: string, m?: string, s?: string, ms?: string) => Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0) + (ms ? Number(`0.${ms}`) : 0);

/** Timed cues, or null when the text has no timestamps (then it's a script). */
export function parseTranscript(raw: string): Cue[] | null {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const range = new RegExp(String.raw`^\s*${TIME}\s*-->\s*${TIME}`);
  const lines = text.split("\n");
  if (lines.some((l) => range.test(l))) {
    const cues: Cue[] = [];
    let cur: Cue | null = null;
    for (const line of lines) {
      const m = range.exec(line);
      if (m) {
        cur = { startSec: sec(m[1], m[2], m[3], m[4]), endSec: sec(m[5], m[6], m[7], m[8]), text: "" };
        cues.push(cur);
      } else if (!line.trim()) cur = null;
      else if (cur) cur.text += ` ${line}`;
    }
    return tidy(cues);
  }
  // "[00:12] text", "(1:02:03) text", "00:12 text", "00:12 - 00:15 text"; the time may be on its own line.
  const stamp = new RegExp(String.raw`^\s*[\[(]?${TIME}[\])]?(?:\s*[-–—]\s*[\[(]?${TIME}[\])]?)?\s*[:\-–—]?\s*(.*)$`);
  const cues: (Cue & { open: boolean })[] = [];
  let stamped = 0;
  for (const line of lines) {
    const m = stamp.exec(line);
    if (m) {
      stamped++;
      const start = sec(m[1], m[2], m[3], m[4]);
      const hasEnd = m[7] !== undefined;
      cues.push({ startSec: start, endSec: hasEnd ? sec(m[5], m[6], m[7], m[8]) : start, open: !hasEnd, text: m[9] ?? "" });
    } else if (line.trim() && cues.length) cues[cues.length - 1].text += ` ${line}`;
  }
  if (stamped < 2) return null;
  cues.forEach((c, i) => {
    // A line without an end runs to the next one; the last gets reading time.
    if (c.open) c.endSec = cues[i + 1]?.startSec ?? c.startSec + Math.max(2, c.text.trim().split(/\s+/).length / 2.7);
  });
  return tidy(cues);
}

function tidy(cues: Cue[]): Cue[] {
  const out: Cue[] = [];
  for (const c of [...cues].sort((a, b) => a.startSec - b.startSec)) {
    const text = c.text.replace(/<[^>]+>/g, "").replace(/\{\\[^}]*\}/g, "").replace(/\s+/g, " ").trim();
    if (!text || c.endSec <= c.startSec) continue;
    const prev = out[out.length - 1];
    // Rolling captions (YouTube) repeat the previous line; keep only what's new.
    const fresh = prev && text.toLowerCase().startsWith(prev.text.toLowerCase()) ? text.slice(prev.text.length).trim() : text;
    if (!fresh) prev.endSec = Math.max(prev.endSec, c.endSec);
    else out.push({ startSec: c.startSec, endSec: c.endSec, text: fresh });
  }
  return out;
}

/** Joins short cues until a moment is at least minSec, breaking early at sentence ends and never past maxSec. */
export function groupCues(cues: Cue[], minSec = 2.5, maxSec = 6): Cue[] {
  const out: Cue[] = [];
  let cur: Cue | null = null;
  for (const c of cues) {
    if (cur && (c.startSec - cur.endSec > 1.5 || c.endSec - cur.startSec > maxSec)) {
      out.push(cur);
      cur = null;
    }
    cur = cur ? { startSec: cur.startSec, endSec: Math.max(cur.endSec, c.endSec), text: `${cur.text} ${c.text}` } : { ...c };
    const length = cur.endSec - cur.startSec;
    if (length >= maxSec || (length >= minSec && /[.!?…]["')\]]?$/.test(cur.text))) {
      out.push(cur);
      cur = null;
    }
  }
  if (cur) out.push(cur);
  return out;
}
