import { GoogleGenAI, Type, type ContentListUnion } from "@google/genai";
import type { z } from "zod";
import { BlueprintDraftSchema, buildArchitectPrompt, type BlueprintDraft, type ProductionSettings, type VideoTask } from "../src/core";
import { VIDEO_RESULT_SCHEMAS, buildWatchRequest, prepareVideoPart, type VideoInput, type WatchOptions } from "./video";

const DEFAULT_MODEL = "gemini-3.1-pro-preview";
const DEFAULT_TTS_MODEL = "gemini-3.8-flash-tts";
const DEFAULT_VEO_MODEL = "veo-3.1-fast-generate-preview";

const str = { type: Type.STRING };
export const SCRIPT_SCHEMA = {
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
  /** Text-to-speech model for voiceovers. */
  ttsModel?: string;
  /** Veo model for generated B-roll. */
  veoModel?: string;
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
    ttsModel: process.env.GEMINI_TTS_MODEL || DEFAULT_TTS_MODEL,
    veoModel: process.env.GEMINI_VEO_MODEL || DEFAULT_VEO_MODEL,
    timeoutMs: Number(process.env.GEMINI_TIMEOUT_MS) || 120_000,
    videoTimeoutMs: Number(process.env.GEMINI_VIDEO_TIMEOUT_MS) || 600_000,
    maxAttempts: Number(process.env.GEMINI_MAX_ATTEMPTS) || 3,
  };
}

export interface Planner {
  available: boolean;
  /** Who plans scripts: "gemini" (default) or "openrouter". */
  provider?: string;
  model: string;
  videoModel?: string;
  plan(script: string, settings: ProductionSettings): Promise<BlueprintDraft>;
  /** Gemini watches the video (frames + audio). Returns task-specific JSON, already validated. */
  watch?(video: VideoInput, task: VideoTask, settings: ProductionSettings, opts: WatchOptions): Promise<unknown>;
  ttsModel?: string;
  veoModel?: string;
  /** Text-to-speech. Returns WAV, or raw 16-bit PCM (mimeType says which, e.g. audio/L16;rate=24000). */
  speak?(text: string, opts: { voice?: string; style?: string }): Promise<{ data: Buffer; mimeType: string }>;
  /** Text-to-video (Veo). Writes an MP4 to outputPath. Costs money per second generated. */
  generateClip?(
    prompt: string,
    opts: { aspectRatio: "16:9" | "9:16"; durationSec: 4 | 6 | 8; negativePrompt?: string; outputPath: string },
  ): Promise<void>;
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

  const ttsModel = config.ttsModel || DEFAULT_TTS_MODEL;
  const veoModel = config.veoModel || DEFAULT_VEO_MODEL;

  function wrapError(err: unknown, what: string): LlmError {
    if (err instanceof LlmError) return err;
    const status = (err as { status?: number }).status;
    const message = err instanceof Error ? err.message : String(err);
    return new LlmError(`${what} failed${status ? ` (${status})` : ""}: ${message}`, status === undefined || status === 429 || status >= 500);
  }

  return {
    available: Boolean(ai),
    model,
    videoModel,
    ttsModel,
    veoModel,
    speak(text, opts) {
      return withRetry(async () => {
        try {
          const response = await client().models.generateContent({
            model: ttsModel,
            contents: [{ role: "user", parts: [{ text: opts.style ? `Say in a ${opts.style} tone: ${text}` : text }] }],
            config: {
              responseModalities: ["AUDIO"],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: opts.voice || "Kore" } } },
              abortSignal: AbortSignal.timeout(config.timeoutMs ?? 120_000),
            },
          });
          const part = response.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
          if (!part?.inlineData?.data) throw new LlmError("Text-to-speech returned no audio.", true);
          return { data: Buffer.from(part.inlineData.data, "base64"), mimeType: part.inlineData.mimeType || "audio/L16;rate=24000" };
        } catch (err) {
          throw wrapError(err, "Gemini text-to-speech");
        }
      });
    },
    async generateClip(prompt, opts) {
      let operation;
      try {
        operation = await client().models.generateVideos({
          model: veoModel,
          prompt,
          config: {
            numberOfVideos: 1,
            aspectRatio: opts.aspectRatio,
            durationSeconds: opts.durationSec,
            negativePrompt: opts.negativePrompt || undefined,
          },
        });
        const deadline = Date.now() + (config.videoTimeoutMs ?? 600_000);
        while (!operation.done) {
          if (Date.now() > deadline) throw new LlmError("Veo generation timed out.", false);
          await new Promise((r) => setTimeout(r, 8000));
          operation = await client().operations.getVideosOperation({ operation });
        }
      } catch (err) {
        throw wrapError(err, "Veo video generation");
      }
      if (operation.error) throw new LlmError(`Veo video generation failed: ${JSON.stringify(operation.error)}`, false);
      const video = operation.response?.generatedVideos?.[0]?.video;
      if (!video) throw new LlmError("Veo returned no video (it may have been filtered by safety checks).", false);
      if (video.videoBytes) {
        const fs = await import("node:fs");
        fs.writeFileSync(opts.outputPath, Buffer.from(video.videoBytes, "base64"));
      } else {
        await client().files.download({ file: video, downloadPath: opts.outputPath });
      }
    },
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
