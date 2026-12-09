import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildBlueprint, exportBlueprint, type VideoBlueprint } from "../src/core";
import { createApp } from "../server/app";
import type { Planner } from "../server/gemini";
import { findFfmpeg } from "../server/ffmpeg";
import { processInbox } from "../server/inbox";
import { createMcpServer } from "../server/mcp";
import { ArchitectService } from "../server/service";
import { BlueprintStore } from "../server/store";
import { assertPublicHost, isYouTubeUrl, parseVideoInput } from "../server/video";

const PLAN = {
  title: "Raw interview",
  overallTone: "candid",
  footageSummary: "Founder talks to camera about AI editing.",
  sourceDurationSec: 60,
  segments: [
    { segment: "Editing used to take me a week.", sourceInSec: 12.4, sourceOutSec: 15.1, visibleNow: "founder close-up", broll: false, visualConcept: "", primarySubject: "founder", transition: "cold open" },
    { segment: "Now an AI watches the footage for me.", sourceInSec: 2.0, sourceOutSec: 5.6, visibleNow: "founder mid shot", broll: true, visualConcept: "screen recording of timeline auto-cutting", primarySubject: "timeline", transition: "hard cut" },
    { segment: "And it picks the best take.", sourceInSec: 30, sourceOutSec: 32.5, visibleNow: "founder smiles", broll: true, visualConcept: "takes lined up, one highlighted", primarySubject: "takes", transition: "whip" },
  ],
  removed: [{ sourceInSec: 5.6, sourceOutSec: 12.4, reason: "false start" }],
};
const REVIEW = {
  summary: "Solid but slow middle.",
  overallScore: 6.5,
  hook: { score: 7, endsAtSec: 4.2, technique: "bold claim", notes: "Lands in time." },
  pacing: { averageShotSec: 3.1, notes: "Sags at 0:20." },
  issues: [{ atSec: 20, endSec: 26, severity: "high", category: "pacing", note: "Talking head for 6s", fix: "Insert B-roll" }],
  strengths: ["Clear audio"],
};

function videoPlanner(calls: unknown[] = []): Planner {
  return {
    available: true,
    model: "fake",
    videoModel: "fake-video",
    async plan() {
      return { title: "x", overallTone: "", segments: [{ segment: "x" }] };
    },
    async watch(video, task, _settings, opts) {
      calls.push({ video, task, opts });
      if (task === "plan_edit") return PLAN;
      if (task === "review_cut") return REVIEW;
      return { summary: "s", durationSec: 10, hook: { endsAtSec: 3, technique: "t", whyItWorks: "w" }, averageShotSec: 2, shots: [], styleNotes: [], replicationTips: [] };
    },
  };
}

describe("hook window (3-5s)", () => {
  it("spans several quick cuts until the minimum is reached", () => {
    const bp = buildBlueprint(
      { title: "t", segments: [{ segment: "a", durationSec: 1.5 }, { segment: "b", durationSec: 1.5 }, { segment: "c", durationSec: 1 }, { segment: "d", durationSec: 3 }] },
      {},
      { source: "agent" },
    );
    expect(bp.settings.hookMinSec).toBe(3);
    expect(bp.settings.hookMaxSec).toBe(5);
    expect(bp.segments.map((s) => s.isHook)).toEqual([true, true, false, false]);
    expect(bp.qa.find((q) => q.code === "HOOK_TOO_LONG")).toBeUndefined();
  });

  it("allows a single hook shot up to hookMaxSec but flags one that overruns", () => {
    const ok = buildBlueprint({ title: "t", segments: [{ segment: "one two three four five six seven eight nine ten eleven twelve" }, { segment: "next" }] }, {}, { source: "agent" });
    expect(ok.segments[0].durationSec).toBeGreaterThan(4);
    expect(ok.qa.find((q) => q.code === "SEGMENT_TOO_LONG")).toBeUndefined();
    const long = buildBlueprint({ title: "t", segments: [{ segment: "x", durationSec: 6 }, { segment: "y" }] }, {}, { source: "agent" });
    expect(long.qa.find((q) => q.code === "HOOK_TOO_LONG")).toBeDefined();
  });
});

describe("video input parsing", () => {
  it("detects YouTube and validates sources", () => {
    expect(isYouTubeUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe(true);
    expect(isYouTubeUrl("https://youtu.be/dQw4w9WgXcQ")).toBe(true);
    expect(isYouTubeUrl("https://www.youtube.com/shorts/abcdefghijk")).toBe(true);
    expect(isYouTubeUrl("https://example.com/v.mp4")).toBe(false);
    expect(parseVideoInput({ videoUrl: "https://youtu.be/dQw4w9WgXcQ" }, { allowLocalFiles: false }).kind).toBe("youtube");
    expect(() => parseVideoInput({ videoUrl: "http://example.com/v.mp4" }, { allowLocalFiles: false })).toThrow(/https/);
    expect(() => parseVideoInput({ filePath: "/etc/passwd" }, { allowLocalFiles: false })).toThrow(/local CLI/);
    expect(() => parseVideoInput({}, { allowLocalFiles: true })).toThrow(/exactly one/);
  });

  it("refuses private network targets", async () => {
    await expect(assertPublicHost("https://127.0.0.1/x.mp4")).rejects.toThrow(/private/);
    await expect(assertPublicHost("https://10.1.2.3/x.mp4")).rejects.toThrow(/private/);
    await expect(assertPublicHost("https://[::1]/x.mp4")).rejects.toThrow(/private/);
    await expect(assertPublicHost("https://169.254.169.254/latest")).rejects.toThrow(/private/);
  });
});

describe("analyzeVideo", () => {
  it("turns footage into an A-roll rough cut with source in/out points", async () => {
    const svc = new ArchitectService(new BlueprintStore(null), videoPlanner());
    const result = await svc.analyzeVideo({
      video: { kind: "youtube", url: "https://youtu.be/dQw4w9WgXcQ" },
      task: "plan_edit",
      settings: { fps: 25 },
    });
    if (result.task !== "plan_edit") throw new Error("wrong task");
    const bp = result.blueprint;
    expect(bp.source).toBe("gemini_video");
    expect(bp.sourceMedia?.name).toBe("youtube_dQw4w9WgXcQ.mp4");
    expect(bp.segments[0]).toMatchObject({ sourceInSec: 12.4, sourceOutSec: 15.1, broll: false, durationLocked: true });
    expect(bp.segments[0].durationSec).toBeCloseTo(2.72, 1);
    expect(bp.segments[0].visualConcept).toMatch(/^A-roll/);
    expect(bp.qa.some((q) => q.code === "CUT_FROM_SOURCE")).toBe(true);

    // Exports: A-roll track + B-roll only where broll=true.
    const otio = JSON.parse(exportBlueprint(bp, "otio").content);
    expect(otio.tracks.children.map((t: { name: string }) => t.name)).toEqual(["V1 - A-roll", "V2 - B-roll", "A1 - A-roll audio"]);
    const v1 = otio.tracks.children[0].children[0];
    expect(v1.source_range.start_time.value).toBe(Math.round(12.4 * 25));
    expect(otio.tracks.children[1].children[0].OTIO_SCHEMA).toBe("Gap.1");
    const jsonl = exportBlueprint(bp, "generation_jsonl").content.trim().split("\n");
    expect(jsonl).toHaveLength(2);
    expect(exportBlueprint(bp, "edl").content).toContain("AROLL");
    const xml = exportBlueprint(bp, "fcp7xml").content;
    expect(xml).toContain("<in>310</in>");
    expect(xml).toContain("<audio>");
    expect(exportBlueprint(bp, "fcpxml").content).toContain('lane="1"');

    // Splitting a source-timed segment divides its source range.
    const split = svc.editSegments(bp.id, [{ op: "split", segmentId: bp.segments[1].id, atText: "watches" }]);
    expect(split.segments[1].sourceOutSec).toBe(split.segments[2].sourceInSec);
    expect(split.segments[1].sourceInSec).toBe(2);
    expect(split.segments[2].sourceOutSec).toBe(5.6);
  });

  it("reviews a cut against a blueprint and needs a Gemini key", async () => {
    const calls: Array<{ opts: { blueprintSummary?: string } }> = [];
    const svc = new ArchitectService(new BlueprintStore(null), videoPlanner(calls as unknown[]));
    const bp = svc.createFromDraft({ draft: { title: "t", segments: [{ segment: "Hello world." }] } });
    const res = await svc.analyzeVideo({ video: { kind: "url", url: "https://example.com/v.mp4" }, task: "review_cut", blueprintId: bp.id });
    expect(res.task).toBe("review_cut");
    expect(calls[0].opts.blueprintSummary).toContain("Hello world.");

    const noKey = new ArchitectService(new BlueprintStore(null), { ...videoPlanner(), available: false });
    await expect(noKey.analyzeVideo({ video: { kind: "youtube", url: "https://youtu.be/dQw4w9WgXcQ" }, task: "breakdown" })).rejects.toThrow(
      /GEMINI_API_KEY/,
    );
  });
});

describe("MCP analyze_video", () => {
  it("is exposed with filePath only for local servers", async () => {
    const svc = new ArchitectService(new BlueprintStore(null), videoPlanner());
    const listTools = async (allowLocalFiles: boolean) => {
      const server = createMcpServer(svc, "http://t", { allowLocalFiles });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "t", version: "1" });
      await Promise.all([server.connect(a), client.connect(b)]);
      return client;
    };
    const remote = await listTools(false);
    const tool = (await remote.listTools()).tools.find((t) => t.name === "analyze_video")!;
    expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain("filePath");
    const res = await remote.callTool({ name: "analyze_video", arguments: { task: "plan_edit", videoUrl: "https://youtu.be/dQw4w9WgXcQ" } });
    expect((res.structuredContent as { blueprint: VideoBlueprint }).blueprint.segments).toHaveLength(3);

    const local = await listTools(true);
    const localTool = (await local.listTools()).tools.find((t) => t.name === "analyze_video")!;
    expect(Object.keys(localTool.inputSchema.properties ?? {})).toContain("filePath");
  });
});

describe("REST video upload", () => {
  it("accepts a raw video body", async () => {
    const calls: Array<{ video: { kind: string; mimeType?: string } }> = [];
    const app = createApp(new ArchitectService(new BlueprintStore(null), videoPlanner(calls as unknown[])), {
      apiTokens: [],
      corsOrigins: ["*"],
      rateLimitPerMinute: 100,
      aiRateLimitPerMinute: 100,
      trustProxy: false,
      maxUploadMb: 5,
      allowLocalFiles: false,
    });
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const res = await fetch(`${base}/api/v1/videos/analyze?task=review_cut`, {
        method: "POST",
        headers: { "content-type": "video/webm" },
        body: new Uint8Array([1, 2, 3, 4]),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).review.overallScore).toBe(6.5);
      expect(calls[0].video).toMatchObject({ kind: "bytes", mimeType: "video/webm" });

      const json = await fetch(`${base}/api/v1/videos/analyze`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ task: "plan_edit", videoUrl: "https://youtu.be/dQw4w9WgXcQ" }),
      });
      expect(json.status).toBe(201);
    } finally {
      server.close();
    }
  });
});

describe("git inbox", () => {
  it("processes script, segment and video jobs idempotently", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "va-inbox-"));
    const inbox = path.join(dir, "inbox");
    const outbox = path.join(dir, "outbox");
    fs.mkdirSync(inbox);
    fs.writeFileSync(path.join(inbox, "README.md"), "ignored");
    fs.writeFileSync(path.join(inbox, "my-short.txt"), "Stop scrolling. This changes how you edit forever.");
    fs.writeFileSync(path.join(inbox, "agent-plan.json"), JSON.stringify({ type: "segments", title: "Agent", segments: [{ segment: "Hi." }] }));
    fs.writeFileSync(path.join(inbox, "review.json"), JSON.stringify({ type: "video", task: "review_cut", videoUrl: "https://youtu.be/dQw4w9WgXcQ" }));
    fs.writeFileSync(path.join(inbox, "broken.json"), "{nope");

    const svc = new ArchitectService(new BlueprintStore(null), { ...videoPlanner(), available: true });
    const first = await processInbox(svc, inbox, outbox);
    const byJob = Object.fromEntries(first.map((r) => [r.job, r.status]));
    expect(byJob).toEqual({ "agent-plan.json": "done", "broken.json": "error", "my-short.txt": "done", "review.json": "done" });
    expect(fs.existsSync(path.join(outbox, "my-short", "timeline.otio"))).toBe(true);
    expect(fs.existsSync(path.join(outbox, "my-short", "generation.jsonl"))).toBe(true);
    if (findFfmpeg()) {
      // Every planned job also comes back as a finished video.
      expect(fs.existsSync(path.join(outbox, "my-short", "video.mp4"))).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(outbox, "my-short", "render.json"), "utf8")).path).toBe("video.mp4");
    }
    expect(fs.readFileSync(path.join(outbox, "review", "review.md"), "utf8")).toContain("Talking head for 6s");

    const second = await processInbox(svc, inbox, outbox);
    expect(second.find((r) => r.job === "my-short.txt")?.status).toBe("skipped");
    expect(second.find((r) => r.job === "broken.json")?.status).toBe("error");
  });
});
