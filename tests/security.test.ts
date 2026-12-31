import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp, openServerRefusal, type AppConfig } from "../server/app";
import type { Planner } from "../server/gemini";
import { MediaStore } from "../server/media";
import { ArchitectService } from "../server/service";
import { BlueprintStore } from "../server/store";
import { canUseEnvProxy } from "../server/proxy";
import { assertPublicHost, isPrivateAddress } from "../server/video";

const noPlanner: Planner = { available: false, model: "none", plan: async () => ({ segments: [] }) } as unknown as Planner;

const open: AppConfig = {
  apiTokens: [],
  corsOrigins: ["*"],
  rateLimitPerMinute: 1000,
  aiRateLimitPerMinute: 1000,
  trustProxy: false,
  maxUploadMb: 5,
  allowLocalFiles: false,
};

function get(port: number, urlPath: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: urlPath, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("open server (no API_TOKEN) is not reachable from other websites", () => {
  const h = (headers: Record<string, string>) => ({ get: (n: string) => headers[n.toLowerCase()] });

  it("accepts localhost, IP addresses and APP_URL's host", () => {
    expect(openServerRefusal(h({ host: "localhost:3000" }), open)).toBeNull();
    expect(openServerRefusal(h({ host: "127.0.0.1:3000" }), open)).toBeNull();
    expect(openServerRefusal(h({ host: "[::1]:3000" }), open)).toBeNull();
    expect(openServerRefusal(h({ host: "192.168.1.20:8080" }), open)).toBeNull();
    expect(openServerRefusal(h({ host: "va.example.com" }), { ...open, publicUrl: "https://va.example.com" })).toBeNull();
  });

  it("refuses other host names (DNS rebinding)", () => {
    expect(openServerRefusal(h({ host: "evil.example:3000" }), open)).toMatch(/API_TOKEN/);
  });

  it("refuses cross-site browser requests unless the origin is listed", () => {
    expect(openServerRefusal(h({ host: "localhost:3000", origin: "http://localhost:3000" }), open)).toBeNull();
    expect(openServerRefusal(h({ host: "localhost:3000", origin: "https://evil.example" }), open)).toMatch(/Cross-site/);
    expect(openServerRefusal(h({ host: "localhost:3000", origin: "null" }), open)).toMatch(/Cross-site/);
    expect(
      openServerRefusal(h({ host: "localhost:3000", origin: "https://tool.example" }), { ...open, corsOrigins: ["https://tool.example"] }),
    ).toBeNull();
  });

  it("doesn't apply once a token is set", () => {
    expect(openServerRefusal(h({ host: "evil.example", origin: "https://evil.example" }), { ...open, apiTokens: ["t"] })).toBeNull();
  });
});

describe("HTTP hardening", () => {
  let server: http.Server;
  let port: number;
  let svgId: string;
  let pngId: string;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "va-sec-"));

  beforeAll(async () => {
    const media = new MediaStore(path.join(dir, "media"));
    const svg = path.join(dir, "x.svg");
    fs.writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const png = path.join(dir, "x.png");
    // 1x1 PNG
    fs.writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
    svgId = (await media.addStream("x.svg", fs.createReadStream(svg), 1e6, "image/svg+xml").catch(() => media.addLocalFile(svg))).id;
    pngId = (await media.addLocalFile(png)).id;
    const service = new ArchitectService(new BlueprintStore(null), noPlanner, { media });
    server = createApp(service, open).listen(0);
    await new Promise((r) => server.once("listening", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses a rebinding Host and a cross-site Origin, allows same-origin", async () => {
    expect((await get(port, "/api/v1/blueprints", { host: "evil.example:1234" })).status).toBe(403);
    const cross = await get(port, "/api/v1/blueprints", { host: `localhost:${port}`, origin: "https://evil.example" });
    expect(cross.status).toBe(403);
    expect(cross.headers["access-control-allow-origin"]).toBeUndefined();
    expect((await get(port, "/api/v1/blueprints", { host: `localhost:${port}`, origin: `http://localhost:${port}` })).status).toBe(200);
    expect((await get(port, "/api/v1/blueprints")).status).toBe(200); // bots send no Origin
  });

  it("serves SVG and other non-media as a sandboxed download, real images inline", async () => {
    const svg = await get(port, `/api/v1/media/${svgId}/file`);
    expect(svg.status).toBe(200);
    expect(svg.headers["content-type"]).toMatch(/^application\/octet-stream/);
    expect(svg.headers["content-disposition"]).toBe("attachment");
    expect(svg.headers["content-security-policy"]).toMatch(/sandbox/);
    const png = await get(port, `/api/v1/media/${pngId}/file`);
    expect(png.headers["content-type"]).toMatch(/^image\/png/);
    expect(png.headers["content-disposition"]).toBeUndefined();
  });
});

describe("private address check", () => {
  it("catches IPv4-mapped IPv6 in hex form, NAT64 and the usual ranges", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "64:ff9b::7f00:1", "fd00::1"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "2606:4700::1111", "::ffff:808:808"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });
});

describe("behind a proxy without DNS (cloud sandboxes)", () => {
  it("lets the proxy resolve public names but still refuses private addresses and local names", async () => {
    expect([canUseEnvProxy("22.21.0"), canUseEnvProxy("24.5.0"), canUseEnvProxy("26.0.0"), canUseEnvProxy("22.10.0"), canUseEnvProxy("20.19.0")]).toEqual([true, true, true, false, false]);
    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:9");
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    try {
      if (canUseEnvProxy()) await expect(assertPublicHost("https://no-such-host.invalid.example/")).resolves.toBeUndefined();
      for (const url of ["https://127.0.0.1/", "https://169.254.169.254/", "https://metadata.google.internal/", "https://printer.local/", "https://intranet/"]) {
        await expect(assertPublicHost(url), url).rejects.toThrow();
      }
    } finally {
      vi.unstubAllEnvs();
    }
    await expect(assertPublicHost("https://no-such-host.invalid.example/")).rejects.toThrow();
  });
});
