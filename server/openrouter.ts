/**
 * OpenRouter as the script planner: any chat model on OpenRouter (Grok,
 * Claude, GPT, Gemini, Llama…) can split a script into shots. Video watching,
 * Gemini voice and Veo still need GEMINI_API_KEY.
 */
import { BlueprintDraftSchema, buildArchitectPrompt, type BlueprintDraft, type ProductionSettings } from "../src/core";
import { createGeminiPlanner, geminiConfigFromEnv, LlmError, SCRIPT_SCHEMA, type Planner } from "./gemini";

type Env = Record<string, string | undefined>;

export interface OpenRouterConfig {
  apiKey?: string;
  model: string;
  origin: string;
  timeoutMs: number;
  maxAttempts: number;
}

export function openRouterConfigFromEnv(env: Env = process.env): OpenRouterConfig {
  const key = env.OPENROUTER_API_KEY;
  return {
    apiKey: key && !/^MY_|^your[-_]/i.test(key) ? key : undefined,
    model: env.OPENROUTER_MODEL || "openrouter/auto",
    origin: (env.OPENROUTER_API_ORIGIN || "https://openrouter.ai").replace(/\/$/, ""),
    timeoutMs: Number(env.OPENROUTER_TIMEOUT_MS) || 120_000,
    maxAttempts: Number(env.OPENROUTER_MAX_ATTEMPTS) || 3,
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
  async function once(script: string, settings: ProductionSettings): Promise<BlueprintDraft> {
    let res: Response;
    try {
      res = await fetchImpl(`${cfg.origin}/api/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json", "X-Title": "Video Architect" },
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0.7,
          messages: [
            { role: "system", content: "Reply with one JSON object that matches the requested schema. No prose." },
            { role: "user", content: buildArchitectPrompt(script, settings) },
          ],
          response_format: { type: "json_schema", json_schema: { name: "video_blueprint", strict: false, schema: toJsonSchema(SCRIPT_SCHEMA) } },
        }),
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
    } catch (err) {
      throw new LlmError(`OpenRouter request failed: ${err instanceof Error ? err.message : err}`, true);
    }
    const text = await res.text();
    if (!res.ok) {
      throw new LlmError(`OpenRouter request failed (${res.status}): ${text.slice(0, 300)}`, res.status === 429 || res.status >= 500);
    }
    let content: unknown;
    try {
      content = JSON.parse(text)?.choices?.[0]?.message?.content;
    } catch {
      throw new LlmError("OpenRouter returned an unreadable response.", true);
    }
    if (typeof content !== "string" || !content.trim()) throw new LlmError("OpenRouter returned an empty reply.", true);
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

/**
 * The planner the app uses. Gemini plans scripts when GEMINI_API_KEY is set
 * (unless PLANNER=openrouter); otherwise OpenRouter does, if it has a key.
 * Video watching, Gemini voice and Veo are only offered when Gemini is set up.
 */
export function createPlanner(env: Env = process.env, fetchImpl: typeof fetch = fetch): Planner {
  const gemini = createGeminiPlanner(geminiConfigFromEnv());
  const or = openRouterConfigFromEnv(env);
  if (!or.apiKey) return gemini;
  if (gemini.available && env.PLANNER !== "openrouter") return gemini;
  // Without a Gemini key, drop Gemini-only features so nothing offers them.
  const base: Partial<Planner> = gemini.available ? gemini : {};
  return { ...base, available: true, provider: "openrouter", model: or.model, plan: createOpenRouterPlan(or, fetchImpl) };
}
