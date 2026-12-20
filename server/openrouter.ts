/**
 * Script planners other than Gemini. OpenRouter (any model it hosts) and OpenAI
 * share the Chat Completions format; Claude lives in ./anthropic. Video
 * watching, Gemini voice and Veo still need GEMINI_API_KEY.
 */
import { BlueprintDraftSchema, buildArchitectPrompt, type BlueprintDraft, type ProductionSettings } from "../src/core";
import { createGeminiPlanner, geminiConfigFromEnv, LlmError, SCRIPT_SCHEMA, type Planner } from "./gemini";
import { envKey } from "./env";
import { anthropicConfigFromEnv, createAnthropicPlan } from "./anthropic";

type Env = Record<string, string | undefined>;

export interface OpenRouterConfig {
  apiKey?: string;
  model: string;
  origin: string;
  timeoutMs: number;
  maxAttempts: number;
  /** Full Chat Completions URL; defaults to OpenRouter's. */
  endpoint?: string;
  /** Name used in error messages. */
  label?: string;
  /** Omitted for reasoning models, which reject it. */
  temperature?: number;
}

export function openRouterConfigFromEnv(env: Env = process.env): OpenRouterConfig {
  const key = env.OPENROUTER_API_KEY;
  return {
    apiKey: envKey(key),
    model: env.OPENROUTER_MODEL || "openrouter/auto",
    origin: (env.OPENROUTER_API_ORIGIN || "https://openrouter.ai").replace(/\/$/, ""),
    timeoutMs: Number(env.OPENROUTER_TIMEOUT_MS) || 120_000,
    maxAttempts: Number(env.OPENROUTER_MAX_ATTEMPTS) || 3,
    temperature: 0.7,
  };
}

export const DEFAULT_OPENAI_MODEL = "gpt-6.2-sol";

/** OpenAI directly (OPENAI_API_KEY), through the same Chat Completions code. */
export function openAiConfigFromEnv(env: Env = process.env): OpenRouterConfig {
  const base = (env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  return {
    apiKey: envKey(env.OPENAI_API_KEY),
    model: env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
    origin: new URL(base).origin,
    endpoint: `${base}/chat/completions`,
    label: "OpenAI",
    timeoutMs: Number(env.OPENAI_TIMEOUT_MS) || 300_000,
    maxAttempts: Number(env.OPENAI_MAX_ATTEMPTS) || 3,
  };
}

/** Gemini's responseSchema (Type.STRING…) → plain JSON Schema. */
export function toJsonSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toJsonSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    out[k] = k === "type" && typeof v === "string" ? v.toLowerCase() : toJsonSchema(v);
  }
  return out;
}

/** Pulls the JSON object out of a chat reply (tolerates ```json fences and chatter). */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new LlmError("Model reply contained no JSON object.", true);
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    throw new LlmError("Model returned invalid JSON.", true);
  }
}

export function createOpenRouterPlan(cfg: OpenRouterConfig, fetchImpl: typeof fetch = fetch) {
  const label = cfg.label ?? "OpenRouter";
  async function once(script: string, settings: ProductionSettings): Promise<BlueprintDraft> {
    let res: Response;
    try {
      res = await fetchImpl(cfg.endpoint ?? `${cfg.origin}/api/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json", "X-Title": "Video Architect" },
        body: JSON.stringify({
          model: cfg.model,
          ...(cfg.temperature === undefined ? {} : { temperature: cfg.temperature }),
          messages: [
            { role: "system", content: "Reply with one JSON object that matches the requested schema. No prose." },
            { role: "user", content: buildArchitectPrompt(script, settings) },
          ],
          response_format: { type: "json_schema", json_schema: { name: "video_blueprint", strict: false, schema: toJsonSchema(SCRIPT_SCHEMA) } },
        }),
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
    } catch (err) {
      throw new LlmError(`${label} request failed: ${err instanceof Error ? err.message : err}`, true);
    }
    const text = await res.text();
    if (!res.ok) {
      throw new LlmError(`${label} request failed (${res.status}): ${text.slice(0, 300)}`, res.status === 429 || res.status >= 500);
    }
    let content: unknown;
    try {
      content = JSON.parse(text)?.choices?.[0]?.message?.content;
    } catch {
      throw new LlmError(`${label} returned an unreadable response.`, true);
    }
    if (typeof content !== "string" || !content.trim()) throw new LlmError(`${label} returned an empty reply.`, true);
    const result = BlueprintDraftSchema.safeParse(extractJson(content));
    if (!result.success) {
      const issue = result.error.issues[0];
      throw new LlmError(`Model output failed validation at ${issue?.path.join(".") || "root"}: ${issue?.message ?? "unknown"}`, true);
    }
    return result.data;
  }

  return async function plan(script: string, settings: ProductionSettings): Promise<BlueprintDraft> {
    let last: unknown;
    for (let attempt = 1; attempt <= Math.max(1, cfg.maxAttempts); attempt++) {
      try {
        return await once(script, settings);
      } catch (err) {
        last = err;
        if (!(err instanceof LlmError) || !err.retryable || attempt === cfg.maxAttempts) break;
        await new Promise((r) => setTimeout(r, Math.min(8000, 500 * 2 ** (attempt - 1))));
      }
    }
    throw last;
  };
}

export const PLANNER_IDS = ["gemini", "anthropic", "openai", "openrouter"] as const;
export type PlannerId = (typeof PLANNER_IDS)[number];

/**
 * The planner the app uses: PLANNER (gemini | anthropic | openai | openrouter) when
 * that one has a key, otherwise the first with a key in that order. Gemini's
 * extra powers (watching video, voice, Veo) stay available whenever GEMINI_API_KEY
 * is set, whichever model plans scripts.
 */
export function createPlanner(env: Env = process.env, fetchImpl: typeof fetch = fetch): Planner {
  const gemini = createGeminiPlanner(geminiConfigFromEnv());
  const claude = anthropicConfigFromEnv(env);
  const openai = openAiConfigFromEnv(env);
  const or = openRouterConfigFromEnv(env);
  const available: Record<PlannerId, boolean> = {
    gemini: gemini.available,
    anthropic: Boolean(claude.apiKey),
    openai: Boolean(openai.apiKey),
    openrouter: Boolean(or.apiKey),
  };
  const wanted = env.PLANNER as PlannerId | undefined;
  const choice = wanted && available[wanted] ? wanted : PLANNER_IDS.find((id) => available[id]);
  if (!choice || choice === "gemini") return gemini;
  // Without a Gemini key, drop Gemini-only features so nothing offers them.
  const base: Partial<Planner> = gemini.available ? gemini : {};
  if (choice === "anthropic") return { ...base, available: true, provider: "anthropic", model: claude.model, plan: createAnthropicPlan(claude) };
  const cfg = choice === "openai" ? openai : or;
  return { ...base, available: true, provider: choice, model: cfg.model, plan: createOpenRouterPlan(cfg, fetchImpl) };
}
