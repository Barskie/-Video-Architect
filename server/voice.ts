/**
 * Voiceover per segment: Gemini text-to-speech when GEMINI_API_KEY is set,
 * otherwise the computer's built-in voice (macOS `say`, Linux `espeak-ng`,
 * Windows SAPI). Clips are cached by text+voice so re-renders are free.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { VideoBlueprint } from "../src/core";
import { probeMedia } from "./ffmpeg";
import type { Planner } from "./gemini";

export type VoiceProvider = "gemini" | "system";
export type VoiceSetting = VoiceProvider | "auto" | "none";

export interface VoiceClip {
  path: string;
  durationSec: number;
}

type SystemEngine = "say" | "espeak-ng" | "espeak" | "powershell";
let systemEngine: SystemEngine | null | undefined;

export function systemVoiceEngine(): SystemEngine | null {
  if (systemEngine !== undefined) return systemEngine;
  systemEngine = null;
  const candidates: [SystemEngine, string, string[]][] =
    process.platform === "darwin"
      ? [["say", "say", ["-v", "?"]]]
      : process.platform === "win32"
        ? [["powershell", "powershell", ["-NoProfile", "-Command", "Add-Type -AssemblyName System.Speech"]]]
        : [
            ["espeak-ng", "espeak-ng", ["--version"]],
            ["espeak", "espeak", ["--version"]],
          ];
  for (const [engine, bin, args] of candidates) {
    const r = spawnSync(bin, args, { timeout: 15_000, stdio: "ignore" });
    if (r.status === 0) {
      systemEngine = engine;
      break;
    }
  }
  return systemEngine;
}

/** Which provider "auto" resolves to here. */
export function resolveVoice(setting: VoiceSetting | undefined, planner: Planner): VoiceProvider | null {
  const s = setting ?? "auto";
  if (s === "none") return null;
  if (s === "gemini") return planner.available && planner.speak ? "gemini" : null;
  if (s === "system") return systemVoiceEngine() ? "system" : null;
  if (planner.available && planner.speak) return "gemini";
  return systemVoiceEngine() ? "system" : null;
}

function writeWavFromPcm(pcm: Buffer, sampleRate: number, file: string) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, pcm]));
}

/** Saves Gemini TTS output (WAV, or headerless 16-bit PCM) as a .wav file. */
export function saveSpeech(audio: { data: Buffer; mimeType: string }, file: string) {
  if (audio.data.subarray(0, 4).toString("ascii") === "RIFF") {
    fs.writeFileSync(file, audio.data);
    return;
  }
  const rate = Number((audio.mimeType.match(/rate=(\d+)/i) ?? [])[1]) || 24000;
  writeWavFromPcm(audio.data, rate, file);
}

function speakSystem(text: string, out: string, voice?: string) {
  const engine = systemVoiceEngine();
  if (!engine) throw new Error("No built-in text-to-speech engine found on this computer.");
  const txt = out + ".txt";
  fs.writeFileSync(txt, text);
  let r;
  if (engine === "say") {
    const aiff = out.replace(/\.wav$/, ".aiff");
    r = spawnSync("say", [...(voice ? ["-v", voice] : []), "-o", aiff, "-f", txt], { timeout: 120_000 });
    if (r.status === 0) {
      // Convert AIFF → WAV with ffmpeg so the renderer gets one format.
      const ff = spawnSync(process.env.FFMPEG_PATH || "ffmpeg", ["-v", "error", "-y", "-i", aiff, out], { timeout: 60_000 });
      fs.rmSync(aiff, { force: true });
      if (ff.status !== 0) throw new Error("Could not convert macOS speech to WAV (is ffmpeg installed?).");
    }
  } else if (engine === "powershell") {
    const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ${voice ? `$s.SelectVoice('${voice.replace(/'/g, "")}'); ` : ""}$s.SetOutputToWaveFile('${out.replace(/'/g, "''")}'); $s.Speak([IO.File]::ReadAllText('${txt.replace(/'/g, "''")}')); $s.Dispose()`;
    r = spawnSync("powershell", ["-NoProfile", "-Command", ps], { timeout: 120_000 });
  } else {
    r = spawnSync(engine, [...(voice ? ["-v", voice] : []), "-w", out, "-f", txt], { timeout: 120_000 });
  }
  fs.rmSync(txt, { force: true });
  if (!r || r.status !== 0 || !fs.existsSync(out)) throw new Error(`Built-in text-to-speech (${engine}) failed.`);
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]);
      }
    }),
  );
  return results;
}

/**
 * Synthesises one clip per segment that has narration and no source audio.
 * Returns clip paths and real durations (used to re-time the blueprint).
 */
export async function buildVoiceover(
  bp: VideoBlueprint,
  opts: {
    provider: VoiceProvider;
    planner: Planner;
    cacheDir: string;
    voice?: string;
    style?: string;
    onProgress?: (done: number, total: number) => void;
  },
): Promise<Map<string, VoiceClip>> {
  fs.mkdirSync(opts.cacheDir, { recursive: true });
  const todo = bp.segments.filter((s) => s.sourceInSec === null && s.segment.trim());
  let done = 0;
  const clips = await mapLimit(todo, opts.provider === "gemini" ? 3 : 1, async (seg) => {
    const key = crypto
      .createHash("sha256")
      .update([opts.provider, opts.voice ?? "", opts.style ?? "", seg.segment.trim()].join("\u0000"))
      .digest("hex")
      .slice(0, 32);
    const file = path.join(opts.cacheDir, `vo_${key}.wav`);
    if (!fs.existsSync(file)) {
      const tmp = file.replace(/\.wav$/, `.${process.pid}.tmp.wav`);
      if (opts.provider === "gemini") saveSpeech(await opts.planner.speak!(seg.segment.trim(), { voice: opts.voice, style: opts.style }), tmp);
      else speakSystem(seg.segment.trim(), tmp, opts.voice);
      fs.renameSync(tmp, file);
    }
    const probe = await probeMedia(file);
    opts.onProgress?.(++done, todo.length);
    return [seg.id, { path: file, durationSec: probe.durationSec ?? 0 }] as const;
  });
  return new Map(clips);
}
