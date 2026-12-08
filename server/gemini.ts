import { GoogleGenAI, Type } from "@google/genai";
import { BlueprintDraftSchema, buildArchitectPrompt, type BlueprintDraft, type ProductionSettings } from "../src/core";

const DEFAULT_MODEL = "gemini-3.1-pro-preview";

const str = { type: Type.STRING };
const RESPONSE_SCHEMA = {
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
  timeoutMs?: number;
  maxAttempts?: number;
}

export function geminiConfigFromEnv(): GeminiConfig {
  const key = process.env.GEMINI_API_KEY;
  return {
    apiKey: key && key !== "MY_GEMINI_API_KEY" ? key : undefined,
    model: process.env.GEMINI_MODEL || DEFAULT_MODEL,
    timeoutMs: Number(process.env.GEMINI_TIMEOUT_MS) || 120_000,
    maxAttempts: Number(process.env.GEMINI_MAX_ATTEMPTS) || 3,
  };
}

export function createGeminiPlanner(config: GeminiConfig) {
  const ai = config.apiKey ? new GoogleGenAI({ apiKey: config.apiKey }) : null;
  const model = config.model || DEFAULT_MODEL;
  const maxAttempts = Math.max(1, config.maxAttempts ?? 3);
  const timeoutMs = config.timeoutMs ?? 120_000;

  async function once(script: string, settings: ProductionSettings): Promise<BlueprintDraft> {
    if (!ai) throw new LlmError("GEMINI_API_KEY is not configured on the server.", false);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await ai.models.generateContent({
        model,
        contents: buildArchitectPrompt(script, settings),
        config: {
          responseMimeType: "application/json",
          responseSchema: RESPONSE_SCHEMA,
          abortSignal: controller.signal,
          temperature: 0.7,
        },
      });
      let parsed: unknown;
      try {
        parsed = JSON.parse(response.text || "");
      } catch {
        throw new LlmError("Model returned invalid JSON.", true);
      }
      const result = BlueprintDraftSchema.safeParse(parsed);
      if (!result.success) {
        throw new LlmError(`Model output failed validation: ${result.error.issues[0]?.message ?? "unknown"}`, true);
      }
      return result.data;
    } catch (err) {
      if (err instanceof LlmError) throw err;
      if (controller.signal.aborted) throw new LlmError(`Gemini timed out after ${timeoutMs}ms.`, true);
      const status = (err as { status?: number }).status;
      const message = err instanceof Error ? err.message : String(err);
      const retryable = status === undefined || status === 429 || status >= 500;
      throw new LlmError(`Gemini request failed${status ? ` (${status})` : ""}: ${message}`, retryable);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    available: Boolean(ai),
    model,
    async plan(script: string, settings: ProductionSettings): Promise<BlueprintDraft> {
      let lastError: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          return await once(script, settings);
        } catch (err) {
          lastError = err;
          if (!(err instanceof LlmError) || !err.retryable || attempt === maxAttempts) break;
          const delay = Math.min(8000, 500 * 2 ** (attempt - 1)) + Math.random() * 250;
          await new Promise((r) => setTimeout(r, delay));
        }
      }
      throw lastError;
    },
  };
}

export type Planner = ReturnType<typeof createGeminiPlanner>;
