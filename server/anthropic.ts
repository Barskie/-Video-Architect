/**
 * Claude as the script planner (ANTHROPIC_API_KEY). Uses structured outputs so
 * the reply is JSON in the blueprint's shape, then validates it like every
 * other planner. Watching video, Gemini voice and Veo still need GEMINI_API_KEY.
 */
import Anthropic from "@anthropic-ai/sdk";
import { BlueprintDraftSchema, buildArchitectPrompt, type BlueprintDraft, type ProductionSettings } from "../src/core";
import { envKey } from "./env";
import { LlmError, SCRIPT_SCHEMA } from "./gemini";

type Env = Record<string, string | undefined>;
type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface AnthropicConfig {
  apiKey?: string;
  model: string;
  effort: Effort;
  timeoutMs: number;
  maxAttempts: number;
}

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";

export function anthropicConfigFromEnv(env: Env = process.env): AnthropicConfig {
  const effort = env.ANTHROPIC_EFFORT as Effort | undefined;
  return {
    apiKey: envKey(env.ANTHROPIC_API_KEY),
    model: env.ANTHROPIC_MODEL || DEFAULT_ANTHROPIC_MODEL,
    effort: effort && ["low", "medium", "high", "xhigh", "max"].includes(effort) ? effort : "medium",
    timeoutMs: Number(env.ANTHROPIC_TIMEOUT_MS) || 300_000,
    maxAttempts: Number(env.ANTHROPIC_MAX_ATTEMPTS) || 2,
  };
}

/**
 * Gemini's responseSchema → JSON Schema for structured outputs: lowercase type
 * names and `additionalProperties: false` on every object (the API requires it).
 */
export function toStrictJsonSchema(schema: unknown): Record<string, unknown> {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) out[k] = k === "type" && typeof v === "string" ? v.toLowerCase() : walk(v);
    if (out.type === "object") out.additionalProperties = false;
    return out;
  };
  return walk(schema) as Record<string, unknown>;
}

/** The slice of the SDK client the planner uses, so tests can pass a fake. */
export interface AnthropicLike {
  beta: { messages: { create(body: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming): Promise<Anthropic.Beta.Messages.BetaMessage> } };
}

const SYSTEM = "You are a video editor's shot planner. Reply with one JSON object in the requested schema.";

export function createAnthropicPlan(cfg: AnthropicConfig, client?: AnthropicLike) {
  const api: AnthropicLike = client ?? new Anthropic({ apiKey: cfg.apiKey, timeout: cfg.timeoutMs });
  const schema = toStrictJsonSchema(SCRIPT_SCHEMA);

  async function once(script: string, settings: ProductionSettings): Promise<BlueprintDraft> {
    let res: Anthropic.Beta.Messages.BetaMessage;
    try {
      res = await api.beta.messages.create({
        model: cfg.model,
        max_tokens: 16000,
        // If a safety classifier declines, the API retries on Anthropic's recommended model
        // in the same call. Models without fallbacks just run alone.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: cfg.effort, format: { type: "json_schema", schema } },
        system: SYSTEM,
        messages: [{ role: "user", content: buildArchitectPrompt(script, settings) }],
      });
    } catch (err) {
      // The SDK already retried rate limits and server errors, so don't retry again here.
      const detail = err instanceof Anthropic.APIError ? `${err.status ?? ""} ${err.message}`.trim() : err instanceof Error ? err.message : String(err);
      throw new LlmError(`Claude request failed: ${detail}`, false);
    }
    if (res.stop_reason === "refusal") {
      throw new LlmError(`Claude declined to plan this script${res.stop_details?.category ? ` (${res.stop_details.category})` : ""}.`, false);
    }
    if (res.stop_reason === "max_tokens") throw new LlmError("Claude's plan was cut off (max_tokens).", true);
    const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    if (!text.trim()) throw new LlmError("Claude returned an empty reply.", true);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new LlmError("Claude returned invalid JSON.", true);
    }
    const result = BlueprintDraftSchema.safeParse(json);
    if (!result.success) {
      const issue = result.error.issues[0];
      throw new LlmError(`Claude's plan failed validation at ${issue?.path.join(".") || "root"}: ${issue?.message ?? "unknown"}`, true);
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
        if (!(err instanceof LlmError) || !err.retryable) break;
      }
    }
    throw last;
  };
}
