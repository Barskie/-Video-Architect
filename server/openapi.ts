import { z } from "zod";
import {
  EXPORT_FORMATS,
  ProductionSettingsSchema,
  SegmentDraftSchema,
  SegmentOperationSchema,
  VideoBlueprintSchema,
} from "../src/core";
import { APP_NAME, APP_VERSION } from "./guide";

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
        "Script → frame-accurate video production blueprint. Built for AI agents and AI video editing pipelines. " +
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
