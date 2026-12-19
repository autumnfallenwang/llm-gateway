import {
  DEFAULT_SYSTEM_PROMPT,
  VALIDATION_CONCURRENCY,
  VALIDATION_MAX_TOKENS,
  VALIDATION_MAX_TOKENS_THINKING,
  VALIDATION_TIMEOUT_MS,
} from "../config.js";
import { getDb } from "../lib/db.js";
import { log } from "../lib/logger.js";
import { complete, errorText, reasoningOptions } from "../lib/pi.js";
import type { ModelValidationResult, ValidateResponse } from "../schemas/validate.js";
import { ensureAnthropicFresh, ensureHostCredentialsFresh } from "./auth.js";
import { createEmbedding } from "./embeddings.js";
import { listModels, type ResolvedModel, resolveModel } from "./registry.js";

// ── Types ───────────────────────────────────────────────────────────────────

export interface ValidationConfig {
  concurrency?: number;
  perModelTimeoutMs?: number;
}

// ── Core functions ──────────────────────────────────────────────────────────

async function validateChatModel(
  resolved: ResolvedModel,
  timeoutMs: number,
): Promise<ModelValidationResult> {
  const start = Date.now();
  try {
    const result = await complete(
      resolved.model,
      {
        systemPrompt: DEFAULT_SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: "Respond with the word 'hello'",
            timestamp: Date.now(),
          },
        ],
      },
      {
        maxTokens: VALIDATION_MAX_TOKENS,
        // Gemini's limit covers its thinking, which it can't turn off: think least, with room.
        ...(resolved.provider === "google" && {
          ...reasoningOptions(resolved.model, "none"),
          maxTokens: VALIDATION_MAX_TOKENS_THINKING,
        }),
        apiKey: resolved.apiKey ?? "ollama",
        signal: AbortSignal.timeout(timeoutMs),
      },
    );

    const latencyMs = Date.now() - start;

    const validStopReasons = ["stop", "length"];
    if (!validStopReasons.includes(result.stopReason)) {
      // The backend's own message says why (an expired login, a model the plan lacks, ...).
      const error = errorText(result) ?? `unexpected stopReason: ${result.stopReason}`;
      return { status: "error", latencyMs, error };
    }

    const text = result.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("");

    if (!text.trim()) {
      return { status: "error", latencyMs, error: "empty response" };
    }

    return { status: "ok", latencyMs };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const message = err instanceof Error ? err.message : "Unknown error";
    return { status: "error", latencyMs, error: message };
  }
}

async function validateEmbeddingModel(
  resolved: ResolvedModel,
  timeoutMs: number,
): Promise<ModelValidationResult> {
  const start = Date.now();
  try {
    const result = await createEmbedding(
      resolved,
      { model: resolved.model.id, input: "test" },
      { signal: AbortSignal.timeout(timeoutMs) },
    );
    const latencyMs = Date.now() - start;

    const first = result.data?.[0];
    let dim = 0;
    if (Array.isArray(first?.embedding)) {
      dim = (first.embedding as number[]).length;
    } else if (typeof first?.embedding === "string") {
      dim = first.embedding.length;
    }

    if (!first || dim === 0) {
      return { status: "error", latencyMs, error: "empty embedding vector" };
    }

    return { status: "ok", latencyMs, embeddingDim: dim };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const message = err instanceof Error ? err.message : "Unknown error";
    return { status: "error", latencyMs, error: message };
  }
}

export function validateSingleModel(
  resolved: ResolvedModel,
  timeoutMs: number,
): Promise<ModelValidationResult> {
  if (resolved.capability === "embedding") {
    return validateEmbeddingModel(resolved, timeoutMs);
  }
  return validateChatModel(resolved, timeoutMs);
}

async function runWithConcurrency<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < tasks.length) {
      const i = nextIndex++;
      results[i] = await tasks[i]();
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

async function validateModels(
  ids: string[],
  scope: "all" | "new",
  config?: ValidationConfig,
): Promise<ValidateResponse["models"]> {
  const concurrency = config?.concurrency ?? VALIDATION_CONCURRENCY;
  const timeoutMs = config?.perModelTimeoutMs ?? VALIDATION_TIMEOUT_MS;
  const models: ValidateResponse["models"] = {};

  log.info(
    { event: "validation.started", scope, model_count: ids.length, concurrency },
    "Starting model validation",
  );

  // Validation calls pi-ai's complete()/embed() directly with the cached apiKey,
  // bypassing the chat-completions route's lazy-refresh dance. Without this call
  // an aged-out Anthropic access token produces a false `error` row for every
  // Anthropic model. Refresh once up front; resolveModel() inside each task then
  // reads the fresh cached key.
  try {
    await ensureAnthropicFresh();
  } catch (err) {
    log.warn(
      { event: "validation.refresh_failed", provider: "anthropic", err },
      "Anthropic refresh failed before validation — Anthropic models will report stale-token errors",
    );
  }
  // Same for the host-file credentials: pick up a Codex login or an API key changed since boot.
  await ensureHostCredentialsFresh();

  const tasks = ids.map((id) => async () => {
    const resolved = resolveModel(id);
    if (!resolved) {
      return { id, result: { status: "error" as const, error: "model not resolvable" } };
    }
    log.debug({ event: "validation.testing", model: id }, "Testing model");
    const result = await validateSingleModel(resolved, timeoutMs);
    log.info(
      {
        event: "validation.completed",
        model: id,
        status: result.status,
        latency_ms: result.latencyMs,
        ...(result.error && { err_message: result.error }),
        ...(result.embeddingDim && { embedding_dim: result.embeddingDim }),
      },
      "Model validation completed",
    );
    return { id, result };
  });

  const results = await runWithConcurrency(tasks, concurrency);
  for (const { id, result } of results) {
    models[id] = result;
  }

  const okCount = Object.values(models).filter((m) => m.status === "ok").length;
  log.info(
    { event: "validation.done", scope, ok_count: okCount, total_count: ids.length },
    "Validation done",
  );
  return models;
}

export async function validateAllModels(config?: ValidationConfig): Promise<ValidateResponse> {
  const models = await validateModels(
    listModels().map((m) => m.id),
    "all",
    config,
  );
  const report: ValidateResponse = { validatedAt: new Date().toISOString(), models };
  getDb().writeValidationReport(report);
  return report;
}

/**
 * Validates only the registered models with no stored result (new Ollama pulls, new
 * pi-ai catalog IDs) and merges them into the report, so already-checked models (and
 * Ollama's GPU) are left alone. Returns the IDs it validated.
 */
export async function validateUnvalidatedModels(config?: ValidationConfig): Promise<string[]> {
  const known = getDb().readValidationReport()?.models ?? {};
  const ids = listModels()
    .map((m) => m.id)
    .filter((id) => !(id in known));
  if (ids.length === 0) return [];
  const models = await validateModels(ids, "new", config);
  getDb().mergeValidationResults(models, new Date().toISOString());
  return ids;
}

export function readValidationReport(): Promise<ValidateResponse | null> {
  return Promise.resolve(getDb().readValidationReport());
}
