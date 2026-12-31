import { z } from "zod";
import {
  EXPORT_FORMATS,
  ProductionSettingsSchema,
  SegmentDraftSchema,
  SegmentOperationSchema,
  VideoBlueprintSchema,
} from "../src/core";
import { APP_NAME, APP_VERSION } from "./guide";
import { BrollRequestSchema } from "./broll";
import { CLIP_SOURCES } from "./clips";
import { MakeVideoSchema, RenderRequestSchema } from "./pipeline";

const js = (schema: z.ZodType, io: "input" | "output" = "input") =>
  z.toJSONSchema(schema, { io, unrepresentable: "any", target: "openapi-3.0" }) as Record<string, unknown>;

export function buildOpenApi(baseUrl: string) {
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const json = (schema: unknown) => ({ "application/json": { schema } });
  const errorResponses = {
    "400": { description: "Invalid input", content: json(ref("Error")) },
    "401": { description: "Missing or invalid bearer token", content: json(ref("Error")) },
    "404": { description: "Not found", content: json(ref("Error")) },
    "429": { description: "Rate limited", content: json(ref("Error")) },
  };
  const idParam = { name: "id", in: "path", required: true, schema: { type: "string" } };

  return {
    openapi: "3.0.3",
    info: {
      title: `${APP_NAME} API`,
      version: APP_VERSION,
      description:
        "Script or footage in, finished MP4 out: frame-accurate production blueprints, Gemini video understanding, voiceover, " +
        "B-roll and ffmpeg rendering. Built for AI agents and AI video editing pipelines. Finished videos download from " +
        "the job's video.downloadUrl (/renders/<id>.mp4, no token needed). " +
        "An MCP server with the same capabilities is available at /mcp (Streamable HTTP).",
    },
    servers: [{ url: `${baseUrl}/api/v1` }],
    security: [{ bearerAuth: [] }, {}],
    components: {
      securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", description: "Required only when the server sets API_TOKEN." } },
      schemas: {
        ProductionSettings: js(ProductionSettingsSchema),
        SegmentDraft: js(SegmentDraftSchema),
        SegmentOperation: js(SegmentOperationSchema),
        VideoBlueprint: js(VideoBlueprintSchema, "output"),
        RenderRequest: js(RenderRequestSchema),
        BrollRequest: js(BrollRequestSchema),
        MakeVideoRequest: js(MakeVideoSchema),
        RenderJob: {
          type: "object",
          properties: {
            id: { type: "string" },
            status: { type: "string", enum: ["queued", "running", "done", "error"] },
            stage: { type: "string" },
            progress: { type: "number" },
            message: { type: "string" },
            blueprintId: { type: "string" },
            video: {
              type: "object",
              properties: {
                downloadUrl: { type: "string" },
                path: { type: "string", description: "Only when the server allows local files" },
                durationSec: { type: "number" },
                width: { type: "integer" },
                height: { type: "integer" },
                bytes: { type: "integer" },
              },
            },
            warnings: { type: "array", items: { type: "string" } },
            error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } } },
          },
        },
        Error: {
          type: "object",
          properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } } } },
        },
      },
    },
    paths: {
      "/": { get: { operationId: "getCapabilities", summary: "Planner availability, defaults and export formats", responses: { "200": { description: "OK" } } } },
      "/blueprints/analyze": {
        post: {
          operationId: "analyzeScript",
          summary: "Plan a script into a timed blueprint (Gemini or offline heuristic)",
          requestBody: {
            required: true,
            content: json({
              type: "object",
              required: ["script"],
              properties: {
                script: { type: "string", maxLength: 50000 },
                title: { type: "string" },
                mode: { type: "string", enum: ["auto", "ai", "heuristic"], default: "auto" },
                settings: ref("ProductionSettings"),
                save: { type: "boolean", default: true, description: "false = return without storing" },
              },
            }),
          },
          responses: { "201": { description: "Created", content: json(ref("VideoBlueprint")) }, ...errorResponses },
        },
      },
      "/blueprints": {
        get: {
          operationId: "listBlueprints",
          summary: "List stored blueprints",
          parameters: [{ name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 200 } }],
          responses: { "200": { description: "OK" }, ...errorResponses },
        },
        post: {
          operationId: "createBlueprintFromSegments",
          summary: "Create a blueprint from agent-planned segments (bring your own LLM)",
          requestBody: {
            required: true,
            content: json({
              type: "object",
              required: ["title", "segments"],
              properties: {
                title: { type: "string" },
                overallTone: { type: "string" },
                script: { type: "string" },
                segments: { type: "array", items: ref("SegmentDraft") },
                settings: ref("ProductionSettings"),
              },
            }),
          },
          responses: { "201": { description: "Created", content: json(ref("VideoBlueprint")) }, ...errorResponses },
        },
      },
      "/blueprints/import": {
        post: {
          operationId: "importBlueprint",
          summary: "Import blueprint JSON (v2 or legacy v1)",
          requestBody: {
            required: true,
            content: json({ type: "object", required: ["blueprint"], properties: { blueprint: { type: "object" }, settings: ref("ProductionSettings") } }),
          },
          responses: { "201": { description: "Created", content: json(ref("VideoBlueprint")) }, ...errorResponses },
        },
      },
      "/blueprints/{id}": {
        get: {
          operationId: "getBlueprint",
          summary: "Get a blueprint",
          parameters: [idParam, { name: "view", in: "query", schema: { type: "string", enum: ["full", "summary"], default: "full" } }],
          responses: { "200": { description: "OK", content: json(ref("VideoBlueprint")) }, ...errorResponses },
        },
        delete: { operationId: "deleteBlueprint", summary: "Delete a blueprint", parameters: [idParam], responses: { "204": { description: "Deleted" }, ...errorResponses } },
      },
      "/blueprints/{id}/operations": {
        post: {
          operationId: "editSegments",
          summary: "Apply segment operations atomically (update/insert/delete/move/split)",
          parameters: [idParam],
          requestBody: {
            required: true,
            content: json({
              type: "object",
              required: ["operations"],
              properties: { operations: { type: "array", items: ref("SegmentOperation") }, expectedRevision: { type: "integer" } },
            }),
          },
          responses: {
            "200": { description: "OK", content: json(ref("VideoBlueprint")) },
            "409": { description: "Revision conflict", content: json(ref("Error")) },
            ...errorResponses,
          },
        },
      },
      "/blueprints/{id}/retime": {
        post: {
          operationId: "retimeBlueprint",
          summary: "Change settings (fps, aspect, pace, target duration) and recompute timing",
          parameters: [idParam],
          requestBody: {
            required: true,
            content: json({ type: "object", required: ["settings"], properties: { settings: ref("ProductionSettings"), expectedRevision: { type: "integer" } } }),
          },
          responses: { "200": { description: "OK", content: json(ref("VideoBlueprint")) }, ...errorResponses },
        },
      },
      "/blueprints/{id}/export/{format}": {
        get: {
          operationId: "exportBlueprint",
          summary: "Export a stored blueprint",
          parameters: [
            idParam,
            { name: "format", in: "path", required: true, schema: { type: "string", enum: [...EXPORT_FORMATS] } },
            { name: "mediaPathPrefix", in: "query", schema: { type: "string" } },
            { name: "mediaExtension", in: "query", schema: { type: "string" } },
            { name: "download", in: "query", schema: { type: "boolean" } },
          ],
          responses: { "200": { description: "File content in the format's MIME type" }, ...errorResponses },
        },
      },
      "/videos/analyze": {
        post: {
          operationId: "analyzeVideo",
          summary: "Gemini watches a video: plan_edit (rough cut), review_cut, breakdown",
          description: "JSON {task, videoUrl|videoBase64|mediaId, ...} or a raw video body (Content-Type video/*) with options in the query string.",
          requestBody: {
            required: true,
            content: {
              ...json({
                type: "object",
                required: ["task"],
                properties: {
                  task: { type: "string", enum: ["plan_edit", "review_cut", "breakdown"] },
                  videoUrl: { type: "string" },
                  videoBase64: { type: "string" },
                  mediaId: { type: "string" },
                  instructions: { type: "string" },
                  blueprintId: { type: "string" },
                  sampleFps: { type: "number" },
                  settings: ref("ProductionSettings"),
                },
              }),
              "video/*": { schema: { type: "string", format: "binary" } },
            },
          },
          responses: { "200": { description: "Review or breakdown" }, "201": { description: "Rough-cut blueprint" }, ...errorResponses },
        },
      },
      "/videos/make": {
        post: {
          operationId: "makeVideo",
          summary: "Script or footage → finished MP4 (plan, voice, B-roll, render) as a background job",
          requestBody: { required: true, content: json({ allOf: [ref("MakeVideoRequest"), { type: "object", properties: { waitSec: { type: "number" } } }] }) },
          responses: { "201": { description: "Finished", content: json(ref("RenderJob")) }, "202": { description: "Started — poll /renders/{id}", content: json(ref("RenderJob")) }, ...errorResponses },
        },
      },
      "/blueprints/{id}/render": {
        post: {
          operationId: "renderBlueprint",
          summary: "Render a blueprint to MP4 (background job)",
          parameters: [idParam],
          requestBody: { content: json({ allOf: [ref("RenderRequest"), { type: "object", properties: { waitSec: { type: "number" } } }] }) },
          responses: { "201": { description: "Finished", content: json(ref("RenderJob")) }, "202": { description: "Started — poll /renders/{id}", content: json(ref("RenderJob")) }, ...errorResponses },
        },
      },
      "/renders": { get: { operationId: "listRenders", summary: "Recent render jobs", responses: { "200": { description: "OK" }, ...errorResponses } } },
      "/renders/{id}": {
        get: {
          operationId: "getRender",
          summary: "Render job status (video.downloadUrl when done)",
          parameters: [idParam, { name: "waitSec", in: "query", schema: { type: "number", minimum: 0, maximum: 290 }, description: "Block up to this long for the job to finish" }],
          responses: { "200": { description: "OK", content: json(ref("RenderJob")) }, ...errorResponses },
        },
      },
      "/media": {
        get: {
          operationId: "listMedia",
          summary: "Media library (footage, B-roll, images, music, generated clips)",
          parameters: [{ name: "kind", in: "query", schema: { type: "string", enum: ["video", "image", "audio", "other"] } }],
          responses: { "200": { description: "OK" }, ...errorResponses },
        },
        post: {
          operationId: "addMedia",
          summary: "Upload a file (raw body + ?name=clip.mp4, streamed to disk) or JSON {url} / {base64, name}",
          parameters: [{ name: "name", in: "query", schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/octet-stream": { schema: { type: "string", format: "binary" } },
              ...json({ type: "object", properties: { url: { type: "string" }, base64: { type: "string" }, name: { type: "string" } } }),
            },
          },
          responses: { "201": { description: "Media record with its med_ id" }, "413": { description: "Too large" }, ...errorResponses },
        },
      },
      "/media/{id}": {
        get: { operationId: "getMedia", summary: "Media record", parameters: [idParam], responses: { "200": { description: "OK" }, ...errorResponses } },
        delete: { operationId: "deleteMedia", summary: "Remove from the library", parameters: [idParam], responses: { "204": { description: "Deleted" }, ...errorResponses } },
      },
      "/clips/search": {
        post: {
          operationId: "findClips",
          summary: "Search YouTube, Giphy, Pexels, Pixabay, Wikimedia Commons and NASA for real clips",
          requestBody: {
            required: true,
            content: json({
              type: "object",
              required: ["query"],
              properties: {
                query: { type: "string", description: "2-4 concrete, filmable words" },
                sources: { type: "array", items: { type: "string", enum: [...CLIP_SOURCES] } },
                kind: { type: "string", enum: ["video", "image"] },
                orientation: { type: "string", enum: ["landscape", "portrait", "square"] },
                rights: { type: "string", enum: ["any", "reusable"] },
                limit: { type: "integer", minimum: 1, maximum: 40 },
              },
            }),
          },
          responses: { "200": { description: "{clips: [{ref, title, rights, …}], skipped}" }, ...errorResponses },
        },
      },
      "/clips/look": {
        post: {
          operationId: "lookAtClip",
          summary: "Frames of a clip with their times, as one JPEG",
          requestBody: { required: true, content: json({ type: "object", required: ["clip"], properties: { clip: { type: "string" }, startSec: { type: "number" }, durationSec: { type: "number" }, frames: { type: "integer", maximum: 24 } } }) },
          responses: { "200": { description: "JPEG" }, ...errorResponses },
        },
      },
      "/clips/pull": {
        post: {
          operationId: "pullClip",
          summary: "Download a clip (or part of it) into the media library, with its credit",
          requestBody: { required: true, content: json({ type: "object", required: ["clip"], properties: { clip: { type: "string", description: "ref from /clips/search, or an https link" }, startSec: { type: "number" }, durationSec: { type: "number" } } }) },
          responses: { "201": { description: "Media record with med_ id, credit and downloadUrl" }, ...errorResponses },
        },
      },
      "/broll": {
        post: {
          operationId: "brollForScript",
          summary: "B-roll for a script or a timed transcript (background job; poll /renders/{id})",
          requestBody: { required: true, content: json({ allOf: [ref("BrollRequest"), { type: "object", properties: { waitSec: { type: "number" } } }] }) },
          responses: { "201": { description: "Finished", content: json(ref("RenderJob")) }, "202": { description: "Started", content: json(ref("RenderJob")) }, ...errorResponses },
        },
      },
      "/uploads": {
        post: {
          operationId: "createUploadLink",
          summary: "Create an expiring upload page the user can open on their phone/computer to send files (for chat apps that can't pass files)",
          requestBody: {
            content: json({ type: "object", properties: { label: { type: "string" }, expiresInHours: { type: "number", minimum: 1, maximum: 168 } } }),
          },
          responses: { "201": { description: "{uploadId, url, expiresAt} — give the url to the user" }, ...errorResponses },
        },
      },
      "/uploads/{id}": {
        get: {
          operationId: "getUpload",
          summary: "Files uploaded through a link so far (media records with med_ ids)",
          parameters: [idParam],
          responses: { "200": { description: "OK" }, ...errorResponses },
        },
      },
      "/media/{id}/file": {
        get: { operationId: "getMediaFile", summary: "Download the media file", parameters: [idParam], responses: { "200": { description: "File" }, ...errorResponses } },
      },
      "/export/{format}": {
        post: {
          operationId: "exportInlineBlueprint",
          summary: "Stateless export: send a blueprint (v2 or draft), receive the file",
          parameters: [{ name: "format", in: "path", required: true, schema: { type: "string", enum: [...EXPORT_FORMATS] } }],
          requestBody: {
            required: true,
            content: json({
              type: "object",
              required: ["blueprint"],
              properties: {
                blueprint: { type: "object" },
                settings: ref("ProductionSettings"),
                mediaPathPrefix: { type: "string" },
                mediaExtension: { type: "string" },
              },
            }),
          },
          responses: { "200": { description: "File content" }, ...errorResponses },
        },
      },
    },
  };
}
