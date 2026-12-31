import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp, type AppConfig } from "../server/app";
import type { Planner } from "../server/gemini";
import { createMcpServer } from "../server/mcp";
import { ArchitectService, scriptCoverage } from "../server/service";
import { BlueprintStore } from "../server/store";

const SCRIPT = "Stop scrolling. This changes how you edit forever. Here is the workflow.";

function fakePlanner(behaviour: "ok" | "fail" | "none"): Planner {
  return {
    available: behaviour !== "none",
    model: "fake-model",
    async plan(script) {
      if (behaviour === "fail") throw new Error("boom");
      return {
        title: "AI Title",
        overallTone: "bold",
        segments: script.split(/(?<=\.)\s+/).map((s) => ({ segment: s, visualConcept: `visual for ${s}` })),
      };
    },
  };
}

const config: AppConfig = {
  apiTokens: ["secret-token"],
  corsOrigins: ["*"],
  rateLimitPerMinute: 1000,
  aiRateLimitPerMinute: 1000,
  trustProxy: false,
  maxUploadMb: 50, allowLocalFiles: false,
};

describe("settings from callers", () => {
  it("vertical platforms come out 9:16, and changing one setting keeps the others (MCP and service)", async () => {
    const service = new ArchitectService(new BlueprintStore(null), fakePlanner("none"));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([createMcpServer(service, "http://x").connect(a), client.connect(b)]);
    const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0].text);
    const bp = await call("analyze_script", { script: SCRIPT, settings: { platform: "tiktok", wordsPerMinute: 190 } });
    expect(bp.settings).toMatchObject({ aspectRatio: "9:16", wordsPerMinute: 190 });
    const re = await call("retime_blueprint", { blueprintId: bp.id, settings: { fps: 25 } });
    expect(re.settings).toMatchObject({ fps: 25, aspectRatio: "9:16", wordsPerMinute: 190, platform: "tiktok" });
    expect(service.createFromDraft({ draft: { title: "x", segments: [{ segment: "Hi." }] }, settings: { platform: "instagram_reels" } }).settings.aspectRatio).toBe("9:16");
  });
});

describe("ArchitectService", () => {
  it("uses the AI planner and falls back to heuristics on failure", async () => {
    const ai = new ArchitectService(new BlueprintStore(null), fakePlanner("ok"));
    const bp = await ai.analyzeScript({ script: SCRIPT });
    expect(bp.source).toBe("gemini");
    expect(bp.segments).toHaveLength(3);

    const failing = new ArchitectService(new BlueprintStore(null), fakePlanner("fail"));
    const fb = await failing.analyzeScript({ script: SCRIPT });
    expect(fb.source).toBe("heuristic");
    expect(fb.qa[0].code).toBe("AI_FALLBACK");
    await expect(failing.analyzeScript({ script: SCRIPT, mode: "ai" })).rejects.toThrow(/boom/);

    const none = new ArchitectService(new BlueprintStore(null), fakePlanner("none"));
    await expect(none.analyzeScript({ script: SCRIPT, mode: "ai" })).rejects.toThrow(/not configured/);
  });

  it("guards revisions", async () => {
    const svc = new ArchitectService(new BlueprintStore(null), fakePlanner("none"));
    const bp = await svc.analyzeScript({ script: SCRIPT });
    const ops = [{ op: "update" as const, segmentId: bp.segments[0].id, patch: { onScreenText: "HI" } }];
    expect(svc.editSegments(bp.id, ops, 1).revision).toBe(2);
    expect(() => svc.editSegments(bp.id, ops, 1)).toThrow(/Revision conflict/);
  });

  it("imports legacy v1 blueprints", () => {
    const svc = new ArchitectService(new BlueprintStore(null), fakePlanner("none"));
    const bp = svc.importBlueprint({
      title: "Old",
      overallTone: "x",
      segments: [{ timestamp: "00:00", segment: "Hello there.", veoPrompt: "legacy prompt", searchLinks: {} }],
    });
    expect(bp.segments[0].generationPrompt).toBe("legacy prompt");
  });

  it("measures script coverage", () => {
    expect(scriptCoverage("a b c d", "a b c d")).toBe(1);
    expect(scriptCoverage("a b c d", "a b")).toBe(0.5);
  });
});

describe("MCP server (in-memory)", () => {
  it("lists tools and runs a full workflow", async () => {
    const svc = new ArchitectService(new BlueprintStore(null), fakePlanner("none"));
    const server = createMcpServer(svc, "http://test");
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);

    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["analyze_script", "create_blueprint_from_segments", "edit_segments", "retime_blueprint", "export_blueprint"]),
    );

    const created = await client.callTool({ name: "analyze_script", arguments: { script: SCRIPT, settings: { aspectRatio: "9:16" } } });
    const summary = created.structuredContent as { id: string; segments: { id: string }[] };
    expect(summary.id).toMatch(/^bp_/);

    const exported = await client.callTool({ name: "export_blueprint", arguments: { blueprintId: summary.id, format: "srt" } });
    const content = exported.content as Array<{ type: string; resource?: { text: string } }>;
    expect(content[1].resource?.text).toContain("-->");

    const bad = await client.callTool({ name: "get_blueprint", arguments: { blueprintId: "bp_doesnotexist" } });
    expect(bad.isError).toBe(true);

    const guide = await client.readResource({ uri: "video-architect://guide" });
    expect(String((guide.contents[0] as { text: string }).text)).toContain("Recommended agent workflow");

    const res = await client.readResource({ uri: `blueprint://${summary.id}/export/edl` });
    expect(String((res.contents[0] as { text: string }).text)).toContain("FCM: NON-DROP FRAME");
    await client.close();
  });
});

describe("HTTP app", () => {
  let server: Server;
  let base: string;
  const auth = { authorization: "Bearer secret-token", "content-type": "application/json" };

  beforeAll(async () => {
    const app = createApp(new ArchitectService(new BlueprintStore(null), fakePlanner("none")), config);
    server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  it("serves public discovery docs", async () => {
    expect((await fetch(`${base}/llms.txt`)).status).toBe(200);
    const openapi = await (await fetch(`${base}/api/v1/openapi.json`)).json();
    expect(openapi.paths["/blueprints/analyze"]).toBeDefined();
    const card = await (await fetch(`${base}/.well-known/mcp.json`)).json();
    expect(card.transports[0].url).toMatch(/\/mcp$/);
  });

  it("requires a bearer token when configured", async () => {
    const res = await fetch(`${base}/api/v1/blueprints`);
    expect(res.status).toBe(401);
  });

  it("runs the REST workflow", async () => {
    const res = await fetch(`${base}/api/v1/blueprints/analyze`, { method: "POST", headers: auth, body: JSON.stringify({ script: SCRIPT }) });
    expect(res.status).toBe(201);
    const bp = await res.json();

    const ops = await fetch(`${base}/api/v1/blueprints/${bp.id}/operations`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ expectedRevision: 1, operations: [{ op: "delete", segmentId: bp.segments[1].id }] }),
    });
    expect(ops.status).toBe(200);
    const conflict = await fetch(`${base}/api/v1/blueprints/${bp.id}/operations`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ expectedRevision: 1, operations: [{ op: "delete", segmentId: bp.segments[0].id }] }),
    });
    expect(conflict.status).toBe(409);

    const edl = await fetch(`${base}/api/v1/blueprints/${bp.id}/export/edl?download=1`, { headers: auth });
    expect(edl.headers.get("content-disposition")).toMatch(/attachment/);
    expect(await edl.text()).toContain("TITLE:");

    const invalid = await fetch(`${base}/api/v1/blueprints/analyze`, { method: "POST", headers: auth, body: JSON.stringify({ script: "" }) });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error.code).toBe("INVALID_INPUT");

    const inline = await fetch(`${base}/api/v1/export/csv`, { method: "POST", headers: auth, body: JSON.stringify({ blueprint: bp }) });
    expect(await inline.text()).toMatch(/^id,index,isHook/);
  });

  it("speaks MCP over Streamable HTTP", async () => {
    const client = new Client({ name: "http-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: "Bearer secret-token" } } }));
    const caps = await client.callTool({ name: "get_capabilities", arguments: {} });
    expect((caps.structuredContent as { exportFormats: unknown[] }).exportFormats.length).toBeGreaterThan(5);
    await client.close();
  });
});
