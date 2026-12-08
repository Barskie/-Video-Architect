import { GoogleGenAI, Type, type ContentListUnion } from "@google/genai";
import type { z } from "zod";
import { BlueprintDraftSchema, buildArchitectPrompt, type BlueprintDraft, type ProductionSettings, type VideoTask } from "../src/core";
import { VIDEO_RESULT_SCHEMAS, buildWatchRequest, prepareVideoPart, type VideoInput, type WatchOptions } from "./video";

const DEFAULT_MODEL = "gemini-3.1-pro-preview";

const str = { type: Type.STRING };
const SCRIPT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    title: str,
    overallTone: str,
    segments: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          segment: { ...str, description: "Verbatim narration for this shot" },
          visualConcept: str,
          primarySubject: str,
          shotType: str,
          cameraMovement: str,
          transition: str,
          onScreenText: str,
          stockQuery: { type: Type.ARRAY, items: str },
          memeReference: str,
          generationPrompt: str,
          negativePrompt: str,
          audioVibe: str,
          sfx: str,
        },
        required: [
          "segment",
          "visualConcept",
          "primarySubject",
          "shotType",
          "cameraMovement",
          "transition",
          "stockQuery",
          "memeReference",
          "generationPrompt",
          "audioVibe",
        ],
      },
    },
  },
  required: ["title", "overallTone", "segments"],
};

export class LlmError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

export interface GeminiConfig {
  apiKey?: string;
  model?: string;
  /** Model used to watch videos (defaults to `model`). */
  videoModel?: string;
  timeoutMs?: number;
  videoTimeoutMs?: number;
  maxAttempts?: number;
}

export function geminiConfigFromEnv(): GeminiConfig {
  const key = process.env.GEMINI_API_KEY;
  return {
    apiKey: key && key !== "MY_GEMINI_API_KEY" ? key : undefined,
    model: process.env.GEMINI_MODEL || DEFAULT_MODEL,
    videoModel: process.env.GEMINI_VIDEO_MODEL || process.env.GEMINI_MODEL || DEFAULT_MODEL,
    timeoutMs: Number(process.env.GEMINI_TIMEOUT_MS) || 120_000,
    videoTimeoutMs: Number(process.env.GEMINI_VIDEO_TIMEOUT_MS) || 600_000,
    maxAttempts: Number(process.env.GEMINI_MAX_ATTEMPTS) || 3,
  };
}

export interface Planner {
  available: boolean;
  model: string;
  videoModel?: string;
  plan(script: string, settings: ProductionSettings): Promise<BlueprintDraft>;
  /** Gemini watches the video (frames + audio). Returns task-specific JSON, already validated. */
  watch?(video: VideoInput, task: VideoTask, settings: ProductionSettings, opts: WatchOptions): Promise<unknown>;
}

export function createGeminiPlanner(config: GeminiConfig): Planner {
  const ai = config.apiKey ? new GoogleGenAI({ apiKey: config.apiKey }) : null;
  const model = config.model || DEFAULT_MODEL;
  const videoModel = config.videoModel || model;
  const maxAttempts = Math.max(1, config.maxAttempts ?? 3);

  function client(): GoogleGenAI {
    if (!ai) throw new LlmError("GEMINI_API_KEY is not configured on the server.", false);
    return ai;
  }

  async function once<T>(args: {
    model: string;
    contents: ContentListUnion;
    schema: object;
    validator: z.ZodType<T>;
    timeoutMs: number;
    temperature: number;
  }): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), args.timeoutMs);
    try {
      const response = await client().models.generateContent({
        model: args.model,
        contents: args.contents,
        config: {
          responseMimeType: "application/json",
          responseSchema: args.schema,
          abortSignal: controller.signal,
          temperature: args.temperature,
        },
      });
      let parsed: unknown;
      try {
        parsed = JSON.parse(response.text || "");
      } catch {
        throw new LlmError("Model returned invalid JSON.", true);
      }
      const result = args.validator.safeParse(parsed);
      if (!result.success) {
        const issue = result.error.issues[0];
        throw new LlmError(`Model output failed validation at ${issue?.path.join(".") || "root"}: ${issue?.message ?? "unknown"}`, true);
      }
      return result.data;
    } catch (err) {
      if (err instanceof LlmError) throw err;
      if (controller.signal.aborted) throw new LlmError(`Gemini timed out after ${args.timeoutMs}ms.`, true);
      const status = (err as { status?: number }).status;
      const message = err instanceof Error ? err.message : String(err);
      const retryable = status === undefined || status === 429 || status >= 500;
      throw new LlmError(`Gemini request failed${status ? ` (${status})` : ""}: ${message}`, retryable);
    } finally {
      clearTimeout(timer);
    }
  }

  async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastError = err;
        if (!(err instanceof LlmError) || !err.retryable || attempt === maxAttempts) break;
        const delay = Math.min(8000, 500 * 2 ** (attempt - 1)) + Math.random() * 250;
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    throw lastError;
  }

  return {
    available: Boolean(ai),
    model,
    videoModel,
    plan(script, settings) {
      return withRetry(() =>
        once({
          model,
          contents: buildArchitectPrompt(script, settings),
          schema: SCRIPT_SCHEMA,
          validator: BlueprintDraftSchema,
          timeoutMs: config.timeoutMs ?? 120_000,
          temperature: 0.7,
        }),
      );
    },
    async watch(video, task, settings, opts) {
      const timeoutMs = config.videoTimeoutMs ?? 600_000;
      const prepared = await prepareVideoPart(client(), video, timeoutMs);
      try {
        const part = opts.sampleFps ? { ...prepared.part, videoMetadata: { fps: opts.sampleFps } } : prepared.part;
        const { prompt, responseSchema } = buildWatchRequest(task, settings, opts);
        return await withRetry(() =>
          once({
            model: videoModel,
            // Video first, then instructions (recommended ordering for Gemini).
            contents: [{ role: "user", parts: [part, { text: prompt }] }],
            schema: responseSchema,
            validator: VIDEO_RESULT_SCHEMAS[task] as z.ZodType<unknown>,
            timeoutMs,
            temperature: 0.4,
          }),
        );
      } finally {
        await prepared.cleanup();
      }
    },
  };
}
