import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createApp } from "../server/app";
import { findFfmpeg, probeMedia } from "../server/ffmpeg";
import type { Planner } from "../server/gemini";
import { JobQueue } from "../server/jobs";
import { MediaStore } from "../server/media";
import { createMcpServer } from "../server/mcp";
import { outputSize, wrapText } from "../server/render";
import { ArchitectService } from "../server/service";
import { BlueprintStore } from "../server/store";
import { saveSpeech } from "../server/voice";

const hasFfmpeg = Boolean(findFfmpeg());
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "va-render-test-"));
const ff = (args: string[]) => {
  const r = spawnSync(findFfmpeg()!.path, ["-v", "error", "-y", ...args]);
  if (r.status !== 0) throw new Error(r.stderr.toString());
};

/** 16-bit mono PCM tone, ~0.15s per word — stands in for Gemini TTS. */
function fakePcm(text: string): Buffer {
  const rate = 24000;
  const n = Math.round(rate * 0.15 * text.split(/\s+/).length);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 220) * 8000), i * 2);
  return buf;
}

function renderPlanner(calls: string[]): Planner {
  return {
    available: true,
    model: "fake",
    ttsModel: "fake-tts",
    veoModel: "fake-veo",
    async plan(script) {
      return {
        title: "Fake plan",
        overallTone: "upbeat",
        segments: script
          .split(/(?<=\.)\s+/)
          .filter(Boolean)
          .map((s, i) => ({ segment: s, onScreenText: i === 1 ? "BIG IDEA" : undefined })),
      };
    },
    async speak(text) {
      calls.push(`speak:${text}`);
      return { data: fakePcm(text), mimeType: "audio/L16;codec=pcm;rate=24000" };
    },
    async generateClip(prompt, opts) {
      calls.push(`veo:${opts.aspectRatio}:${opts.durationSec}`);
      ff(["-f", "lavfi", "-i", "testsrc2=s=720x1280:r=24", "-t", String(opts.durationSec), "-pix_fmt", "yuv420p", opts.outputPath]);
    },
  };
}

function newService(planner: Planner) {
  const dir = fs.mkdtempSync(path.join(tmp, "svc-"));
  return new ArchitectService(new BlueprintStore(null), planner, {
    media: new MediaStore(path.join(dir, "media")),
    jobs: new JobQueue(path.join(dir, "renders")),
  });
}

describe("render helpers", () => {
  it("sizes frames by aspect ratio and quality", () => {
    expect(outputSize("9:16", "standard")).toEqual({ width: 1080, height: 1920 });
    expect(outputSize("16:9", "draft")).toEqual({ width: 960, height: 540 });
    expect(outputSize("4:5", "high")).toEqual({ width: 1080, height: 1350 });
  });

  it("wraps captions to a line budget", () => {
    const lines = wrapText("one two three four five six seven eight nine ten", 10, 3);
    expect(lines.length).toBe(3);
    expect(lines[0]).toBe("one two");
  });

  it("wraps raw PCM speech in a WAV header", () => {
    const file = path.join(tmp, "speech.wav");
    saveSpeech({ data: fakePcm("hello there"), mimeType: "audio/L16;rate=24000" }, file);
    const head = fs.readFileSync(file).subarray(0, 12).toString("ascii");
    expect(head.startsWith("RIFF") && head.endsWith("WAVE")).toBe(true);
    expect(fs.readFileSync(file).readUInt32LE(24)).toBe(24000);
  });
});

describe.skipIf(!hasFfmpeg)("rendering (ffmpeg)", () => {
  let footage: string;
  let still: string;

  beforeAll(() => {
    footage = path.join(tmp, "footage.mp4");
    still = path.join(tmp, "still.png");
    ff(["-f", "lavfi", "-i", "testsrc2=s=640x360:r=25", "-f", "lavfi", "-i", "sine=f=330", "-t", "10", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", footage]);
    ff(["-f", "lavfi", "-i", "gradients=s=400x300", "-frames:v", "1", still]);
  });

  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("make: script → voiced, captioned MP4 whose length matches the re-timed blueprint", async () => {
    const calls: string[] = [];
    const service = newService(renderPlanner(calls));
    const out = path.join(tmp, "made.mp4");
    const result = await service.makeNow(
      {
        script: "Stop scrolling right now. Here is the one big idea that changes everything. Try it tonight.",
        settings: { aspectRatio: "9:16", fps: 30 },
        quality: "draft",
      },
      { allowLocalFiles: true, outputPath: out },
    );
    expect(result.voiceover).toBe("gemini");
    expect(calls.filter((c) => c.startsWith("speak:")).length).toBe(3);
    const bp = service.get(result.blueprintId);
    // Shots were re-timed to the voice and locked.
    expect(bp.segments.every((s) => s.durationLocked)).toBe(true);
    const probe = await probeMedia(out);
    expect(probe.hasAudio).toBe(true);
    expect(probe.width).toBe(540);
    expect(Math.abs((probe.durationSec ?? 0) - bp.totalDurationSec)).toBeLessThan(0.1);
    expect(result.segments.every((s) => s.picture === "card" && s.audio === "voiceover")).toBe(true);

    // Voice clips are cached: re-rendering does not call TTS again.
    calls.length = 0;
    await service.renderNow(bp.id, { quality: "draft" }, { allowLocalFiles: true, outputPath: path.join(tmp, "again.mp4") });
    expect(calls.filter((c) => c.startsWith("speak:")).length).toBe(0);
  });

  it("rough cut: A-roll footage + attached clip and image, frame-exact", async () => {
    const service = newService(renderPlanner([]));
    const src = await service.media.addLocalFile(footage);
    const img = await service.media.addLocalFile(still);
    const bp = service.createFromDraft({
      draft: {
        title: "Cut",
        segments: [
          { segment: "Here is the setup.", sourceInSec: 0.5, sourceOutSec: 2.5, broll: false },
          { segment: "The desk matters.", sourceInSec: 3, sourceOutSec: 5, media: img.id },
          { segment: "That's it.", sourceInSec: 6, sourceOutSec: 8.2 },
        ],
      },
      settings: { aspectRatio: "16:9", fps: 25 },
    });
    const result = await service.renderNow(bp.id, { quality: "draft", sourceMedia: src.id }, { allowLocalFiles: true, outputPath: path.join(tmp, "cut.mp4") });
    expect(result.segments.map((s) => [s.picture, s.audio])).toEqual([
      ["a_roll", "source"],
      ["image", "source"],
      ["a_roll", "source"],
    ]);
    const frames = spawnSync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", result.path]);
    if (frames.status === 0) expect(Number(frames.stdout.toString().trim())).toBe(bp.totalFrames);
    expect(result.warnings).toEqual([]);
  });

  it("generateBroll fills empty B-roll shots with Veo clips and attaches them", async () => {
    const calls: string[] = [];
    const service = newService(renderPlanner(calls));
    const bp = service.createFromDraft({
      draft: { title: "Veo", segments: [{ segment: "A city at night." }, { segment: "Rain on neon signs." }, { segment: "Credits." , broll: false}] },
      settings: { aspectRatio: "9:16" },
    });
    const result = await service.renderNow(
      bp.id,
      { quality: "draft", generateBroll: true, voiceover: "none", maxGeneratedClips: 5 },
      { allowLocalFiles: true, outputPath: path.join(tmp, "veo.mp4") },
    );
    expect(calls.filter((c) => c.startsWith("veo:9:16")).length).toBe(2);
    expect(result.generatedClips).toBe(2);
    expect(result.segments.map((s) => s.picture)).toEqual(["media", "media", "card"]);
    const updated = service.get(bp.id);
    expect(updated.segments[0].media).toMatch(/^med_/);
    expect(service.media.get(updated.segments[0].media!)?.origin).toBe("generated");
  });

  it("refuses local paths where local files are not allowed", async () => {
    const service = newService(renderPlanner([]));
    const bp = service.createFromDraft({ draft: { title: "x", segments: [{ segment: "Hi.", media: still }] } });
    const job = service.startRender(bp.id, { voiceover: "none", quality: "draft" }, { allowLocalFiles: false });
    const done = await service.waitRender(job.id, 60_000);
    // The shot falls back to a card and says why.
    expect(done.status).toBe("done");
    expect(done.result!.warnings.join(" ")).toMatch(/Local files are only readable/);
    const bad = await service.waitRender(service.startRender(bp.id, { outputPath: "/tmp/x.mp4" }, { allowLocalFiles: false }).id, 60_000);
    expect(bad.status).toBe("error");
    expect(bad.error?.code).toBe("LOCAL_FILES_DISABLED");
  });

  it("REST: upload footage, render in the background, download the MP4", async () => {
    const service = newService(renderPlanner([]));
    const app = createApp(service, {
      apiTokens: ["secret"],
      corsOrigins: ["*"],
      rateLimitPerMinute: 1000,
      aiRateLimitPerMinute: 100,
      trustProxy: false,
      maxUploadMb: 20,
      allowLocalFiles: false,
    });
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = { Authorization: "Bearer secret" };
    try {
      const up = await fetch(`${base}/api/v1/media?name=footage.mp4`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "video/mp4" },
        body: fs.readFileSync(footage),
      });
      expect(up.status).toBe(201);
      const media = await up.json();
      expect(media).toMatchObject({ kind: "video", name: "footage.mp4" });
      expect(media.durationSec).toBeCloseTo(10, 0);

      const created = await fetch(`${base}/api/v1/blueprints`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Web cut", segments: [{ segment: "One.", sourceInSec: 1, sourceOutSec: 3 }, { segment: "Two.", sourceInSec: 4, sourceOutSec: 6 }] }),
      });
      const bp = await created.json();

      const start = await fetch(`${base}/api/v1/blueprints/${bp.id}/render`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ sourceMedia: media.id, quality: "draft", waitSec: 120 }),
      });
      const job = await start.json();
      expect(start.status).toBe(201);
      expect(job.status).toBe("done");
      expect(job.video.path).toBeUndefined(); // never leak server paths over HTTP
      expect(job.video.downloadUrl).toBe(`${base}/renders/${job.id}.mp4`);

      // Download link works without the token (capability URL) and supports ranges.
      const dl = await fetch(job.video.downloadUrl, { headers: { Range: "bytes=0-99" } });
      expect(dl.status).toBe(206);
      expect(dl.headers.get("content-type")).toBe("video/mp4");
      expect((await fetch(`${base}/renders/rnd_doesnotexist000000.mp4`)).status).toBe(404);

      const status = await (await fetch(`${base}/api/v1/renders/${job.id}`, { headers: auth })).json();
      expect(status.status).toBe("done");
      expect((await fetch(`${base}/api/v1/media`)).status).toBe(401);
    } finally {
      server.close();
    }
  });

  it("MCP (stdio-style): add_media from a path, make_video from footage", async () => {
    const calls: string[] = [];
    const planner: Planner = {
      ...renderPlanner(calls),
      videoModel: "fake-video",
      async watch() {
        return {
          title: "Footage cut",
          overallTone: "calm",
          footageSummary: "test pattern",
          sourceDurationSec: 10,
          segments: [
            { segment: "First good take.", sourceInSec: 1, sourceOutSec: 3, visibleNow: "pattern", broll: false },
            { segment: "Second good take.", sourceInSec: 5, sourceOutSec: 7.5, visibleNow: "pattern", broll: true, visualConcept: "city" },
          ],
          removed: [{ sourceInSec: 3, sourceOutSec: 5, reason: "dead air" }],
        };
      },
    };
    const service = newService(planner);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await createMcpServer(service, "http://localhost:3000", { allowLocalFiles: true }).connect(a);
    await client.connect(b);
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["add_media", "list_media", "render_video", "make_video", "get_render"]));

    const added = await client.callTool({ name: "add_media", arguments: { filePath: footage } });
    const rec = added.structuredContent as { id: string };
    expect(rec.id).toMatch(/^med_/);

    const outPath = path.join(tmp, "mcp-made.mp4");
    const made = await client.callTool({ name: "make_video", arguments: { video: rec.id, quality: "draft", outputPath: outPath, waitSec: 120 } });
    const view = made.structuredContent as { status: string; video: { path: string; downloadUrl: string }; shots: { picture: string; audio: string }[] };
    expect(made.isError).toBeFalsy();
    expect(view.status).toBe("done");
    expect(view.video.path).toBe(outPath);
    expect(fs.existsSync(outPath)).toBe(true);
    expect(view.shots.map((s) => s.audio)).toEqual(["source", "source"]);
    // Footage A-roll is used; nothing is voiced over real speech.
    expect(calls.filter((c) => c.startsWith("speak:")).length).toBe(0);

    // A remote (HTTP) MCP server must not offer local file paths.
    const [c2, d2] = InMemoryTransport.createLinkedPair();
    const remote = new Client({ name: "r", version: "1" });
    await createMcpServer(service, "https://x.example").connect(c2);
    await remote.connect(d2);
    const addMedia = (await remote.listTools()).tools.find((t) => t.name === "add_media")!;
    expect(Object.keys(addMedia.inputSchema.properties ?? {})).not.toContain("filePath");
    const renderTool = (await remote.listTools()).tools.find((t) => t.name === "render_video")!;
    expect(Object.keys(renderTool.inputSchema.properties ?? {})).not.toContain("outputPath");
  });
});
