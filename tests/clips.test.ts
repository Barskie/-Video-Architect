import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ClipFinder, contactSheet } from "../server/clips";
import { findFfmpeg, probeMedia } from "../server/ffmpeg";
import type { Planner } from "../server/gemini";
import { JobQueue } from "../server/jobs";
import { readKit, renderKit } from "../server/kit";
import { createMcpServer } from "../server/mcp";
import { MediaStore } from "../server/media";
import { ArchitectService } from "../server/service";
import { BlueprintStore } from "../server/store";
import { findYtDlp, installYtDlp, ytDlpAsset } from "../server/ytdlp";
import { groupCues, parseTranscript } from "../src/core";

vi.mock("node:dns/promises", () => ({ default: { lookup: async () => [{ address: "93.184.216.34", family: 4 }] } }));

const ff = findFfmpeg();
const media = describe.skipIf(!ff);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "va-clips-"));
const noPlanner = { available: false, model: "none", plan: async () => ({ segments: [] }) } as unknown as Planner;
const json = (x: unknown) => new Response(JSON.stringify(x), { headers: { "content-type": "application/json" } });
const wide = path.join(tmp, "wide.mp4");
const tall = path.join(tmp, "tall.mp4");
const ytLog = path.join(tmp, "yt-args.jsonl");

const commonsPage = {
  pageid: 179502849,
  title: "File:Traffic situation in Mango Avenue Cebu City.webm",
  index: 2,
  videoinfo: [
    {
      size: 37608566,
      width: 1920,
      height: 1080,
      duration: 48.751,
      url: "https://upload.wikimedia.org/wikipedia/commons/1/16/Traffic_situation.webm?utm_source=commons",
      descriptionurl: "https://commons.wikimedia.org/wiki/File:Traffic_situation_in_Mango_Avenue_Cebu_City.webm",
      mime: "video/webm",
      extmetadata: {
        ObjectName: { value: "Traffic situation in Mango Avenue Cebu City" },
        Artist: { value: '<a href="//commons.wikimedia.org/wiki/User:Lady01v">Lady01v</a>' },
        LicenseShortName: { value: "CC BY-SA 4.0" },
        LicenseUrl: { value: "https://creativecommons.org/licenses/by-sa/4.0" },
      },
      derivatives: [
        { src: "https://upload.wikimedia.org/t/240p.vp9.webm", type: 'video/webm; codecs="vp9, opus"', transcodekey: "240p.vp9.webm", width: 426, height: 240 },
        { src: "https://upload.wikimedia.org/t/1080p.vp9.webm", type: 'video/webm; codecs="vp9, opus"', transcodekey: "1080p.vp9.webm", width: 1920, height: 1080 },
      ],
    },
  ],
};
const pexelsVideo = (id: number, w: number, h: number, duration = 12) => ({
  id,
  width: w,
  height: h,
  duration,
  url: `https://www.pexels.com/video/crowded-subway-platform-${id}/`,
  image: `https://images.pexels.com/videos/${id}/free.jpg`,
  user: { name: "Ana Lee" },
  video_files: [
    { width: w * 2, height: h * 2, link: `https://videos.pexels.com/${id}-uhd.mp4`, file_type: "video/mp4" },
    { width: w, height: h, link: `https://videos.pexels.com/${id}-hd.mp4`, file_type: "video/mp4" },
    { width: w / 2, height: h / 2, link: `https://videos.pexels.com/${id}-sd.mp4`, file_type: "video/mp4" },
  ],
});
const gif = { id: "abc123", title: "Shocked Reaction GIF", url: "https://giphy.com/gifs/abc123", username: "somestudio", images: { original: { mp4: "https://media1.giphy.com/abc123.mp4", width: "480", height: "270" } } };

const urls: string[] = [];
const fakeFetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  urls.push(url);
  if (url.startsWith("https://api.pexels.com/v1/videos/search")) return json({ videos: url.includes("nothing") ? [] : [pexelsVideo(1, 1920, 1080), pexelsVideo(2, 1080, 1920), pexelsVideo(3, 1080, 1920, 14)] });
  const one = /api\.pexels\.com\/v1\/videos\/videos\/(\d+)/.exec(url);
  if (one) return json(pexelsVideo(Number(one[1]), 1080, 1920));
  if (url.startsWith("https://api.giphy.com/v1/gifs/search")) return json({ data: [gif] });
  if (url.startsWith("https://api.giphy.com/v1/gifs/")) return json({ data: gif });
  if (url.startsWith("https://commons.wikimedia.org/")) return json({ query: { pages: [commonsPage] } });
  if (url.startsWith("https://images-api.nasa.gov/")) return new Response("down", { status: 503 });
  if (/\.jpg$/.test(url)) return new Response("no", { status: 404 });
  if (/\.(mp4|webm)(\?|$)/.test(url)) return new Response(fs.readFileSync(url.includes("giphy") ? wide : tall), { headers: { "content-type": "video/mp4" } });
  return new Response("unexpected", { status: 500 });
}) as typeof fetch;

const env = { PEXELS_API_KEY: "px", GIPHY_API_KEY: "gk" } as NodeJS.ProcessEnv;
let n = 0;
function setup() {
  const dir = path.join(tmp, `svc${n++}`);
  const store = new MediaStore(path.join(dir, "media"));
  const clips = new ClipFinder(store, { fetch: fakeFetch, env });
  return { dir, store, clips, service: new ArchitectService(new BlueprintStore(null), noPlanner, { media: store, jobs: new JobQueue(path.join(dir, "renders")), clips }) };
}

beforeAll(() => {
  if (ff) {
    const make = (size: string, sec: number, out: string) =>
      spawnSync(ff.path, ["-y", "-f", "lavfi", "-i", `testsrc=s=${size}:r=30:d=${sec}`, "-f", "lavfi", "-i", `sine=d=${sec}`, "-c:v", ff.h264 ? "libx264" : "mpeg4", "-pix_fmt", "yuv420p", "-shortest", out]);
    make("480x270", 1.5, wide);
    make("270x480", 12, tall);
  }
  // Stands in for yt-dlp: answers searches, "downloads" the fixture, records its arguments.
  const fake = path.join(tmp, "fake-yt-dlp.mjs");
  fs.writeFileSync(
    fake,
    `#!${process.execPath}
import fs from "node:fs";
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("2026.12.12"); process.exit(0); }
fs.appendFileSync(${JSON.stringify(ytLog)}, JSON.stringify(a) + "\\n");
const target = a[a.length - 1];
if (target.includes("botcheck00")) { console.error("ERROR: [youtube] Sign in to confirm you're not a bot"); process.exit(1); }
if (a.includes("-J")) {
  console.log(JSON.stringify({ entries: [{ id: "dQw4w9WgXcQ", title: "Live from the storm", channel: "News Desk", duration: 300, thumbnails: [] }, { id: "UCchannel", title: "a channel" }] }));
  process.exit(0);
}
fs.copyFileSync(${JSON.stringify(tall)}, a[a.indexOf("-o") + 1].replace("%(ext)s", "mp4"));
console.log(JSON.stringify({ id: "dQw4w9WgXcQ", title: "Live from the storm", channel: "News Desk", webpage_url: target, extractor_key: "Youtube", duration: 300, license: target.includes("ccccccccccc") ? "Creative Commons Attribution license (reuse allowed)" : null }));
`,
    { mode: 0o755 },
  );
  vi.stubEnv("YTDLP_PATH", fake);
  vi.stubGlobal("fetch", fakeFetch);
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("transcripts", () => {
  it("reads SRT and VTT, drops markup and rolling repeats", () => {
    const srt = "1\n00:00:01,000 --> 00:00:03,500\n<i>The storm hit</i>\nat midnight.\n\n2\n00:00:03,500 --> 00:00:05,000\nThe storm hit at midnight. Power went out.\n";
    expect(parseTranscript(srt)).toEqual([
      { startSec: 1, endSec: 3.5, text: "The storm hit at midnight." },
      { startSec: 3.5, endSec: 5, text: "Power went out." },
    ]);
    expect(parseTranscript("WEBVTT\n\n00:01.000 --> 00:02.000\nHi there\n")).toEqual([{ startSec: 1, endSec: 2, text: "Hi there" }]);
  });

  it("reads [mm:ss] lines, including times on their own line, and leaves plain scripts alone", () => {
    expect(parseTranscript("[00:05] First thing\n[00:09] Second thing\n1:02:03 Third thing here")).toMatchObject([
      { startSec: 5, endSec: 9, text: "First thing" },
      { startSec: 9, endSec: 3723, text: "Second thing" },
      { startSec: 3723, text: "Third thing here" },
    ]);
    expect(parseTranscript("0:00\nhello world\n0:04\nmore words")?.[0]).toMatchObject({ startSec: 0, endSec: 4, text: "hello world" });
    expect(parseTranscript("Meet me at 10:30 tomorrow. It changes everything.\nSecond line.")).toBeNull();
  });

  it("groups cues into moments without bridging long pauses", () => {
    const g = groupCues([
      { startSec: 0, endSec: 1, text: "One" },
      { startSec: 1, endSec: 3, text: "two." },
      { startSec: 3, endSec: 4, text: "Three" },
      { startSec: 10, endSec: 12, text: "Later" },
    ]);
    expect(g.map((m) => [m.startSec, m.endSec, m.text])).toEqual([[0, 3, "One two."], [3, 4, "Three"], [10, 12, "Later"]]);
  });
});

describe("finding clips", () => {
  it("mixes sources, reports the ones that failed or aren't set up, and never leaks keys", async () => {
    const { clips } = setup();
    const r = await clips.find({ query: "crowded subway", limit: 20 }, true);
    expect(new Set(r.clips.map((c) => c.source))).toEqual(new Set(["pexels", "giphy", "youtube", "wikimedia"]));
    expect(r.skipped.map((s) => s.source).sort()).toEqual(["nasa", "pixabay"]);
    expect(r.skipped.find((s) => s.source === "pixabay")?.reason).toMatch(/PIXABAY_API_KEY/);
    expect(JSON.stringify(r)).not.toMatch(/"(px|gk)"|api_key/);
    const commons = r.clips.find((c) => c.source === "wikimedia")!;
    expect(commons).toMatchObject({ ref: "wikimedia:179502849", author: "Lady01v", license: "CC BY-SA 4.0", rights: "credit" });
    expect(r.clips.find((c) => c.source === "giphy")?.rights).toBe("check");
    expect(r.clips.filter((c) => c.source === "youtube").map((c) => c.ref)).toEqual(["youtube:dQw4w9WgXcQ"]);
  });

  it("rights=reusable drops owned clips and uses YouTube's Creative Commons filter", async () => {
    const { clips } = setup();
    const r = await clips.find({ query: "storm", rights: "reusable", limit: 20 }, true);
    expect(r.clips.some((c) => c.rights === "check")).toBe(false);
    expect(r.clips.find((c) => c.source === "youtube")).toMatchObject({ rights: "credit" });
    expect(fs.readFileSync(ytLog, "utf8").trim().split("\n").pop()).toContain("sp=EgIwAQ");
  });

  it("prefers clips that fit the frame, and off-topic keyword matches don't count", async () => {
    const { clips } = setup();
    const need = { durationSec: 4, orientation: "portrait" as const };
    const best = await clips.options(["crowded subway platform"], need, { sources: ["pexels"], exclude: new Set() }, 1, true);
    expect(best.clips[0].ref).toBe("pexels:2");
    expect((await clips.options(["cooking pasta"], need, { sources: ["wikimedia"], exclude: new Set() }, 1, true)).clips).toEqual([]);
    expect((await clips.options(["city traffic"], need, { sources: ["wikimedia"], exclude: new Set() }, 1, true)).clips).toHaveLength(1);
  });

  it("refuses unknown sources, bad links, and web pages on a shared server", async () => {
    const { clips } = setup();
    await expect(clips.pull({ ref: "netflix:1" }, true)).rejects.toThrow(/Unknown clip source/);
    await expect(clips.pull({ ref: "http://example.com/a.mp4" }, true)).rejects.toThrow(/https link/);
    await expect(clips.pull({ ref: "youtube:--exec=x" }, true)).rejects.toThrow(/Not a YouTube video id/);
    await expect(clips.pull({ ref: "https://vimeo.com/12345" }, false)).rejects.toThrow(/only pulls web pages from YouTube/);
  });
});

media("pulling and looking", () => {
  it("pulls the 1080p file, trims it, keeps the credit, and doesn't pull twice", async () => {
    const { clips, store } = setup();
    const rec = await clips.pull({ ref: "pexels:2", startSec: 2, durationSec: 3 }, true);
    expect(rec).toMatchObject({ origin: "clip", kind: "video", credit: { author: "Ana Lee", rights: "free", source: "pexels" } });
    expect(rec.durationSec).toBeCloseTo(3, 0);
    expect(urls.some((u) => u === "https://videos.pexels.com/2-hd.mp4")).toBe(true);
    expect(urls.some((u) => u.includes("2-uhd"))).toBe(false);
    const before = urls.length;
    expect((await clips.pull({ ref: "pexels:2", startSec: 2, durationSec: 3 }, true)).id).toBe(rec.id);
    expect(urls.length).toBe(before);
    expect(new MediaStore(store.dir).get(rec.id)?.credit?.author).toBe("Ana Lee"); // survives a restart
    await expect(clips.pull({ ref: "pexels:2", startSec: 99 }, true)).rejects.toThrow(/past the end/);
  });

  it("skips the intro on automatic picks, even when the source doesn't say how long the clip is", async () => {
    const { clips } = setup();
    const keys = await Promise.all([clips.pull({ ref: "pexels:2", durationSec: 3, skipIntro: { knownDurationSec: null } }, true), clips.pull({ ref: "pexels:3", durationSec: 3, skipIntro: { knownDurationSec: 12 } }, true)]);
    expect(keys.map((k) => k.sourceKey)).toEqual(["pexels:2#auto+3", "pexels:3#3+3"]);
    for (const k of keys) expect(k.durationSec).toBeCloseTo(3, 0);
  });

  it("starts after a still title slate", async () => {
    const slate = path.join(tmp, "slate.mp4");
    spawnSync(ff!.path, ["-y", "-f", "lavfi", "-i", "color=c=navy:s=270x480:r=30:d=8", "-f", "lavfi", "-i", "testsrc2=s=270x480:r=30:d=8", "-filter_complex", "[0][1]concat=n=2:v=1", "-c:v", ff!.h264 ? "libx264" : "mpeg4", "-pix_fmt", "yuv420p", slate]);
    vi.stubGlobal("fetch", (async (u: RequestInfo | URL, i?: RequestInit) => (/-hd\.mp4$/.test(String(u)) ? new Response(fs.readFileSync(slate), { headers: { "content-type": "video/mp4" } }) : fakeFetch(u, i))) as typeof fetch);
    try {
      const { clips, store } = setup();
      const rec = await clips.pull({ ref: "pexels:9", durationSec: 3, skipIntro: { knownDurationSec: null } }, true);
      const log = spawnSync(ff!.path, ["-i", store.filePath(rec.id)!, "-vf", "freezedetect=n=0.003:d=1", "-f", "null", "-"], { encoding: "utf8" }).stderr;
      expect(log).not.toMatch(/freeze_start/);
      expect(rec.durationSec).toBeCloseTo(3, 0);
    } finally {
      vi.stubGlobal("fetch", fakeFetch);
    }
  });

  it("waits when told to slow down, and falls back to a smaller file when the best is too big", async () => {
    let asked = 0;
    const nasa = { href: "https://images-assets.nasa.gov/video/X/collection.json", data: [{ nasa_id: "X", title: "Rocket launch", media_type: "video", center: "KSC" }] };
    const f = (async (u: RequestInfo | URL) => {
      if (String(u).includes("search")) return asked++ ? json({ collection: { items: [nasa] } }) : new Response("slow down", { status: 429, headers: { "retry-after": "1" } });
      return json(["http://images-assets.nasa.gov/video/X/X~large.mp4", "http://images-assets.nasa.gov/video/X/X~medium.mp4"]);
    }) as typeof fetch;
    vi.stubGlobal("fetch", (async (u: RequestInfo | URL, i?: RequestInit) =>
      String(u).endsWith("~large.mp4") ? new Response("x", { headers: { "content-length": String(9e9), "content-type": "video/mp4" } }) : fakeFetch(u, i)) as typeof fetch);
    try {
      const { store } = setup();
      const rec = await new ClipFinder(store, { fetch: f, env }).pull({ ref: "nasa:X", durationSec: 2 }, true);
      expect(rec.credit).toMatchObject({ author: "NASA/KSC", rights: "free" });
      expect(urls).toContain("https://images-assets.nasa.gov/video/X/X~medium.mp4");
    } finally {
      vi.stubGlobal("fetch", fakeFetch);
    }
  });

  it("pulls only the asked section of a YouTube video, 15 s by default", async () => {
    const { clips } = setup();
    const rec = await clips.pull({ ref: "youtube:dQw4w9WgXcQ", startSec: 42.5, durationSec: 4 }, true);
    expect(rec.credit).toMatchObject({ title: "Live from the storm", author: "News Desk", rights: "check" });
    const last = () => JSON.parse(fs.readFileSync(ytLog, "utf8").trim().split("\n").pop()!) as string[];
    expect(last()[last().indexOf("--download-sections") + 1]).toBe("*42.5-46.5");
    expect(last().slice(-2)).toEqual(["--", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"]);
    expect((await clips.pull({ ref: "https://youtu.be/ccccccccccc" }, false)).credit?.rights).toBe("credit");
    expect(last()[last().indexOf("--download-sections") + 1]).toBe("*0-15");
    expect(last()).toContain("--ignore-config"); // shared server: ignore the machine's own yt-dlp config
    await expect(clips.pull({ ref: "youtube:botcheck000" }, true)).rejects.toThrow(/refused this computer/);
  });

  it("makes a contact sheet with times", async () => {
    const sheet = await contactSheet(tall, { startSec: 2, durationSec: 6, frames: 6 });
    expect(sheet.frames.map((f) => f.atSec)).toEqual([2.5, 3.5, 4.5, 5.5, 6.5, 7.5]);
    const file = path.join(tmp, "sheet.jpg");
    fs.writeFileSync(file, sheet.image);
    expect(await probeMedia(file)).toMatchObject({ hasVideo: true, isImage: true });
  });
});

media("B-roll for a script or transcript", () => {
  const srt = "1\n00:01:10,000 --> 00:01:13,000\nThe subway was crowded.\n\n2\n00:01:20,000 --> 00:01:24,000\nEveryone was waiting on the platform.\n";

  it("keeps the transcript's times and saves files, broll.json and credits.md", async () => {
    const { service, dir } = setup();
    const out = path.join(dir, "broll");
    const r = await service.brollNow({ text: srt, mode: "pull", outputDir: out, settings: { platform: "tiktok" }, sources: ["pexels"] });
    expect(r.timed).toBe(true);
    expect(r.moments.map((m) => [m.startSec, m.endSec])).toEqual([[70, 73], [80, 84]]);
    expect(new Set(r.moments.map((m) => m.clip?.ref)).size).toBe(2); // never the same clip twice
    for (const m of r.moments) expect(fs.existsSync(m.clip!.file!)).toBe(true);
    const saved = JSON.parse(fs.readFileSync(path.join(out, "broll.json"), "utf8"));
    expect(saved.clips[0]).toMatchObject({ startSec: 70, clip: { file: path.basename(r.moments[0].clip!.file!) } });
    expect(fs.readFileSync(path.join(out, "credits.md"), "utf8")).toMatch(/Ana Lee/);
    expect(service.get(r.blueprintId).segments.every((s) => s.media)).toBe(true);
  });

  it("lists options for a plain script, and for moments the agent picked", async () => {
    const { service } = setup();
    const a = await service.brollNow({ text: "The subway is always crowded. Nobody looks up from the phone.", sources: ["pexels"], optionsPerMoment: 2 });
    expect(a.timed).toBe(false);
    expect(a.moments.length).toBeGreaterThan(1);
    expect(a.moments[0].options).toHaveLength(2);
    const b = await service.brollNow({ moments: [{ text: "He couldn't believe it", query: "shocked reaction", startSec: 12, endSec: 14 }], sources: ["giphy"] });
    expect(b.moments[0]).toMatchObject({ startSec: 12, query: "shocked reaction", options: [{ ref: "giphy:abc123", rights: "check" }] });
    await expect(service.brollNow({})).rejects.toThrow(/either text/);
  });
});

media("edit kit", () => {
  it("finds clips, writes a folder an agent can edit, and re-renders from edit.json", async () => {
    const { service, dir } = setup();
    const bp = service.createFromDraft({
      draft: { title: "Subway", segments: [{ segment: "The subway is crowded.", stockQuery: ["crowded subway platform"], onScreenText: "RUSH HOUR", durationSec: 2 }, { segment: "Nothing here.", stockQuery: ["nothing"], primarySubject: "nothing", durationSec: 2 }] },
      settings: { platform: "tiktok" },
    });
    const out = path.join(dir, "kit");
    const r = await service.kitNow(bp.id, { voiceover: "none", quality: "draft", findBroll: true, clipSources: ["pexels"], outputDir: out });
    expect(r.foundClips).toMatchObject([{ segmentId: bp.segments[0].id, ref: "pexels:2", rights: "free" }]);
    expect(r.warnings.join(" ")).toMatch(/no clip attached/);
    for (const f of ["edit.json", "preview.mp4", "captions.srt", "credits.md", "EDITING.md", "blueprint.json", "audio/narration.wav"]) expect(fs.existsSync(path.join(out, f)), f).toBe(true);
    const { data } = readKit(out);
    expect(data.shots.map((s) => s.clip)).toEqual([`clips/${bp.segments[0].id}.mp4`, null]);
    expect(data.shots[0].credit).toMatchObject({ author: "Ana Lee" });
    const clip = await probeMedia(path.join(out, data.shots[0].clip!));
    expect(clip).toMatchObject({ width: 1080, height: 1920, hasAudio: false });
    expect(clip.durationSec).toBeCloseTo(2, 1);
    expect((await probeMedia(path.join(out, "audio/narration.wav"))).durationSec).toBeCloseTo(4, 1);

    // The agent's edit: drop the empty shot, add a trimmed original, change the text.
    const moved = path.join(dir, "moved");
    fs.renameSync(out, moved); // paths are relative, so the folder can move
    const edit = JSON.parse(fs.readFileSync(path.join(moved, "edit.json"), "utf8"));
    edit.shots = [{ ...edit.shots[0], onScreenText: "NEW" }, { id: "extra", durationSec: 1.5, clip: edit.shots[0].original, clipStartSec: 1 }];
    fs.writeFileSync(path.join(moved, "edit.json"), JSON.stringify(edit));
    const final = await renderKit(moved, { quality: "draft" });
    expect(final.path).toBe(path.join(moved, "final.mp4"));
    expect((await probeMedia(final.path)).durationSec).toBeCloseTo(3.5, 1);
    expect(fs.readFileSync(path.join(moved, "captions.srt"), "utf8").match(/-->/g)).toHaveLength(1);

    edit.shots[1].clip = "clips/gone.mp4";
    fs.writeFileSync(path.join(moved, "edit.json"), JSON.stringify(edit));
    await expect(renderKit(moved)).rejects.toThrow(/extra: clip "clips\/gone.mp4" doesn't exist/);
  }, 60_000);

  it("won't write into a folder with other files", async () => {
    const { service, dir } = setup();
    const bp = service.createFromDraft({ draft: { title: "x", segments: [{ segment: "Hi." }] } });
    fs.mkdirSync(path.join(dir, "mine"), { recursive: true });
    fs.writeFileSync(path.join(dir, "mine", "notes.txt"), "keep");
    await expect(service.kitNow(bp.id, { outputDir: path.join(dir, "mine") })).rejects.toThrow(/other files/);
  });
});

media("MCP tools", () => {
  async function connect(local: boolean) {
    const s = setup();
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([createMcpServer(s.service, "http://x", { allowLocalFiles: local }).connect(a), client.connect(b)]);
    return { ...s, client };
  }
  type Content = { type: string; text?: string; mimeType?: string }[];
  const parse = (r: unknown) => JSON.parse((r as { content: Content }).content[0].text!);

  it("find → look → pull works with no blueprint, and returns pictures", async () => {
    const { client, dir } = await connect(true);
    const found = await client.callTool({ name: "find_clips", arguments: { query: "crowded subway", sources: ["pexels"] } });
    expect(parse(found).clips[0]).toMatchObject({ n: 1, ref: "pexels:1" });
    expect((found.content as Content)[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    const look = await client.callTool({ name: "look_at_clip", arguments: { clip: "youtube:dQw4w9WgXcQ", frames: 4 } });
    expect(parse(look).frames).toHaveLength(4);
    expect((look.content as Content)[1].type).toBe("image");
    const pulled = parse(await client.callTool({ name: "pull_clip", arguments: { clips: [{ clip: "pexels:2", durationSec: 2, name: "opener" }, { clip: "netflix:9" }], outputDir: path.join(dir, "my project") } }));
    expect(pulled.clips[0].file).toBe(path.join(dir, "my project", "opener.mp4"));
    expect(fs.existsSync(pulled.clips[0].file)).toBe(true);
    expect(pulled.clips[1].error).toMatch(/Unknown clip source/);
  });

  it("broll_for_script returns the job result; folder tools exist only on the user's computer", async () => {
    const { client } = await connect(true);
    const r = parse(await client.callTool({ name: "broll_for_script", arguments: { text: "[00:02] Crowded subway cars\n[00:06] Waiting on the platform", sources: ["pexels"], waitSec: 30 } }));
    expect(r).toMatchObject({ kind: "broll", status: "done", broll: { timed: true } });
    expect(r.broll.moments[0].options.length).toBeGreaterThan(0);
    const remote = await connect(false);
    const names = (await remote.client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["find_clips", "look_at_clip", "pull_clip", "broll_for_script"]));
    expect(names).not.toContain("make_edit_kit");
    const pull = (await remote.client.listTools()).tools.find((t) => t.name === "pull_clip")!;
    expect(JSON.stringify(pull.inputSchema)).not.toContain("outputDir");
  });
});

describe("yt-dlp install", () => {
  it("refuses a download that doesn't match the published checksum", async () => {
    const target = path.join(tmp, "bin", "yt-dlp");
    const serve = (sum: string) => (async (u: RequestInfo | URL) => new Response(String(u).endsWith("SHA2-256SUMS") ? `${sum}  ${ytDlpAsset()}\n` : "program")) as typeof fetch;
    await expect(installYtDlp(serve("0".repeat(64)), target)).rejects.toThrow(/checksum/);
    expect(fs.existsSync(target)).toBe(false);
    await installYtDlp(serve(crypto.createHash("sha256").update("program").digest("hex")), target);
    expect(fs.readFileSync(target, "utf8")).toBe("program");
    expect(findYtDlp()?.version).toBe("2026.12.12"); // YTDLP_PATH still wins
  });
});
