/**
 * The one place that knows pi-ai's API. pi-ai reshuffles its entry points between
 * releases (0.73 moved OAuth to a subpath; 1.x renamed the package to
 * `@earendil-works/pi-ai` and replaced the global registry with provider
 * collections), so the rest of the gateway imports from here and a future bump
 * touches this file only.
 *
 * We call the per-API stream functions directly with an explicit `apiKey`: the
 * gateway owns its credentials (see services/auth.ts), so pi-ai's own credential
 * store and env-var auth resolution are not used.
 */
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  clampThinkingLevel,
  type Model,
  type ModelThinkingLevel,
  normalizeContext,
  type ProviderStreamOptions,
  isContextOverflow as piIsContextOverflow,
  type StreamFunction,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { stream as anthropicMessages } from "@earendil-works/pi-ai/api/anthropic-messages";
import { stream as googleGenerativeAi } from "@earendil-works/pi-ai/api/google-generative-ai";
import { stream as openaiCodexResponses } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { stream as openaiCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { adjustMaxTokensForThinking } from "@earendil-works/pi-ai/api/simple-options";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";

export type {
  AssistantMessage,
  Context,
  ImageContent,
  Message,
  Model,
  TextContent,
  Tool,
  ToolCall,
  Usage,
} from "@earendil-works/pi-ai";

/** True when a failed reply was the backend refusing an over-long context. */
export const isContextOverflow = piIsContextOverflow;

// Ollama and DeepSeek speak OpenAI chat completions; Anthropic, Codex and Gemini use their own APIs.
const STREAMS: Partial<Record<Api, StreamFunction<never, never>>> = {
  "anthropic-messages": anthropicMessages as StreamFunction<never, never>,
  "openai-completions": openaiCompletions as StreamFunction<never, never>,
  "openai-codex-responses": openaiCodexResponses as StreamFunction<never, never>,
  "google-generative-ai": googleGenerativeAi as StreamFunction<never, never>,
};

type CallObserver = (model: Model<Api>, result: AssistantMessage) => void;
let observer: CallObserver | undefined;

/**
 * Call `fn` with the outcome of every model call, whoever made it (a completion, a validation,
 * the vision fallback) and however it ended: an app that hangs up mid-stream doesn't stop the
 * backend's answer, so its cost still arrives here. `undefined` removes it (tests).
 */
export function observeCalls(fn: CallObserver | undefined): void {
  observer = fn;
}

export function stream(
  model: Model<Api>,
  context: Context,
  options?: ProviderStreamOptions,
): AssistantMessageEventStream {
  const fn = STREAMS[model.api];
  if (!fn) throw new Error(`no backend for API '${model.api}' (model ${model.id})`);
  const opts = { ...options };
  const google = model.api === "google-generative-ai";
  // pi-ai 0.73 defaulted Anthropic max_tokens to a third of the model's maximum; 1.x
  // sends the whole maximum. Keep the old default for callers that don't set one. Gemini gets
  // the same: it's metered, and one gemini-3.1-pro-preview call that usually thinks for 100-350
  // tokens ran for 4 minutes and about $0.80, the price of the whole maximum (2026-12-18).
  if ((model.api === "anthropic-messages" || google) && opts.maxTokens === undefined) {
    opts.maxTokens = Math.floor(model.maxTokens / 3);
  }
  // pi-ai's Anthropic backend drops temperature where the model refuses it; its Codex
  // backend sends it regardless, so drop it here for every model flagged as refusing it.
  if (
    (model.compat as { supportsTemperature?: boolean } | undefined)?.supportsTemperature === false
  ) {
    opts.temperature = undefined;
  }
  const events = fn(
    withCurrentPrice(model) as never,
    normalizeContext(google ? withSignatures(model, context) : context),
    opts as never,
  );
  // Never rejects: a backend failure is a result too (stopReason "error").
  void events.result().then((result) => {
    if (google) rememberSignatures(model, result);
    observer?.(model, result);
  });
  return events;
}

/** Non-streaming call. Backend failures come back as `stopReason: "error"`, not a throw. */
export function complete(
  model: Model<Api>,
  context: Context,
  options?: ProviderStreamOptions,
): Promise<AssistantMessage> {
  return stream(model, context, options).result();
}

/**
 * Why a call failed. The Anthropic and OpenAI SDKs' messages start with the HTTP status
 * (`402: {...}`); Google's is only the error body, so give it the same start.
 */
export function errorText(result: AssistantMessage): string | undefined {
  const text = result.errorMessage;
  if (!text?.startsWith("{")) return text;
  try {
    const { error } = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } };
    if (typeof error?.code === "number" && typeof error.message === "string") {
      return `${error.code}: ${error.message}`;
    }
  } catch {
    // not a JSON error body
  }
  return text;
}

// ── Gemini thought signatures ───────────────────────────────────────────────

// Gemini 3 and later sign a turn's first tool call and answer 400 to a conversation that brings
// the call back unsigned (checked live 2026-12-18). OpenAI's format has no place for the
// signature, so apps can't return it: keep the recent ones here, and for a call not among them
// (another model's, or from before a restart) send the marker Google documents for skipping the
// check (ai.google.dev/gemini-api/docs/thought-signatures).
const SKIP_SIGNATURE = "skip_thought_signature_validator";
const MAX_SIGNATURES = 1000;
const signatures = new Map<string, string>();

const signatureKey = (model: Model<Api>, call: ToolCall) =>
  JSON.stringify([model.id, call.id, call.name, call.arguments]);

function rememberSignatures(model: Model<Api>, result: AssistantMessage): void {
  for (const part of result.content) {
    if (part.type !== "toolCall" || !part.thoughtSignature) continue;
    signatures.set(signatureKey(model, part), part.thoughtSignature);
  }
  for (const oldest of signatures.keys()) {
    if (signatures.size <= MAX_SIGNATURES) break;
    signatures.delete(oldest);
  }
}

function withSignatures(model: Model<Api>, context: Context): Context {
  const messages = context.messages.map((message) => {
    if (message.role !== "assistant") return message;
    let first = true;
    const content = message.content.map((part) => {
      if (part.type !== "toolCall") return part;
      const fallback = first ? SKIP_SIGNATURE : undefined;
      first = false;
      const thoughtSignature =
        part.thoughtSignature ?? signatures.get(signatureKey(model, part)) ?? fallback;
      return thoughtSignature ? { ...part, thoughtSignature } : part;
    });
    return { ...message, content };
  });
  return { ...context, messages };
}

// ── Catalog corrections ─────────────────────────────────────────────────────

// Anthropic rejects a non-default temperature on this one ("`temperature` is deprecated for
// this model", checked live 2026-10-21), but pi-ai's catalog (1.3, still 1.8) doesn't flag
// it. pi-ai 1.5.1 flags claude-sonnet-5 itself; Fable 5.1 and 5.2 take a temperature (5.2
// checked live 2026-11-23). The Codex backend rejects it on every model ("Unsupported
// parameter: temperature", checked live 2026-11-01).
const NO_TEMPERATURE = new Set(["claude-fable-5"]);

// Thinking levels pi-ai's catalog (1.4, still 1.8) marks unsupported (null) that the provider
// takes. DeepSeek's reasoning_effort is none/low/high/max on both its models (api-docs.deepseek.com,
// checked 2026-11-04; a `low` call to deepseek-v4-pro answered), but pi-ai lists only
// high/max for V4 Pro, so `low` was moved up to `high` and never reached DeepSeek.
const THINKING_LEVELS: Record<string, Record<string, string>> = {
  "deepseek-v4-pro": { low: "low" },
};

// Retirement dates (requests fail from that day on) for models pi-ai still lists. Anthropic's:
// platform.claude.com/docs/en/about-claude/model-deprecations, checked 2026-12-04 (pi-ai 1.8
// dropped claude-sonnet-4-5, retired 2026-11-30). Google's: aistudio.google.com/docs/deprecations,
// checked 2026-12-18.
const RETIRES: Record<string, string> = {
  "claude-opus-4-5": "2027-01-22",
  "claude-opus-4-5-20251101": "2027-01-22",
  "gemini-3.1-flash-lite": "2027-05-07",
};

const since = (date: string) => Date.now() >= Date.parse(`${date}T00:00:00Z`);

function retired(id: string): boolean {
  const date = RETIRES[id];
  return date !== undefined && since(date);
}

// Gemini models pi-ai lists that aren't worth registering (2026-12-18).
const GEMINI_LEFT_OUT = new Set([
  // Closed to new accounts: 404 "no longer available to new users".
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.5-pro",
  "gemini-4-argon",
  // Google answers these with gemini-3.6-flash and gemini-3.8-flash, not at the price pi-ai lists
  // for 3.5 (aistudio.google.com/docs/deprecations).
  "gemini-3.5-flash",
  "gemini-3.7-flash",
]);

/**
 * Which of pi-ai's Google models to register: numbered Gemini models. That leaves out Gemma,
 * the deep-research and robotics models, the `-latest` aliases (they change model, and price,
 * under the same name) and the `-customtools` variant.
 */
function offered(m: Model<Api>): boolean {
  if (m.provider !== "google") return true;
  return /^gemini-\d/.test(m.id) && !m.id.endsWith("-customtools") && !GEMINI_LEFT_OUT.has(m.id);
}

/** Dollars per million tokens. */
type Price = Pick<Model<Api>["cost"], "input" | "output" | "cacheRead">;

// Price changes Google has announced (aistudio.google.com/docs/pricing, checked 2026-12-22), so a
// cost is right before and after the day, whether pi-ai's catalog is late with the new price or
// early (1.11.0 listed these ten days ahead). Any other price in the catalog is left alone.
const FLASH_OFFER: Price = { input: 0.75, output: 3.75, cacheRead: 0.075 };
const FLASH_FULL: Price = { input: 1.5, output: 7.5, cacheRead: 0.15 };
const PRICE_CHANGES: Record<string, { on: string; from: Price; to: Price }> = {
  "gemini-3.6-flash": { on: "2027-01-01", from: FLASH_OFFER, to: FLASH_FULL },
  "gemini-3.8-flash": { on: "2027-01-01", from: FLASH_OFFER, to: FLASH_FULL },
};

// From this day Gemini 4 charges 1.25x input for what it writes to its automatic cache, which
// takes prompts of 4,096 tokens and up (aistudio.google.com/docs/caching). Its responses have no
// documented count of those tokens, so all of such a prompt's uncached input counts as written:
// the cost can come out a little high, never low.
const GEMINI_4_CACHE_WRITES = { on: "2027-01-12", rate: 1.25, minTokens: 4096 };

/** The model at today's price. Checked per call: the process outlives a price change. */
function withCurrentPrice(model: Model<Api>): Model<Api> {
  if (model.provider !== "google") return model;
  let { cost } = model;
  const change = PRICE_CHANGES[model.id];
  if (change) {
    const listed = (p: Price) => cost.input === p.input && cost.output === p.output;
    const [current, other] = since(change.on) ? [change.to, change.from] : [change.from, change.to];
    if (listed(other)) cost = { ...cost, ...current };
  }
  const { on, rate, minTokens } = GEMINI_4_CACHE_WRITES;
  if (model.id.startsWith("gemini-4-") && since(on) && !cost.tiers?.length) {
    const { input, output, cacheRead, cacheWrite } = cost;
    const tier = { input: input * rate, output, cacheRead, cacheWrite };
    cost = { ...cost, tiers: [{ inputTokensAbove: minTokens - 1, ...tier }] };
  }
  return cost === model.cost ? model : { ...model, cost };
}

/** pi-ai's static model catalog for a provider, with known catalog gaps corrected. */
export function getModels(
  provider: "anthropic" | "openai-codex" | "deepseek" | "google",
): Model<Api>[] {
  return (getBuiltinModels(provider) as Model<Api>[])
    .filter((m) => !retired(m.id) && offered(m))
    .map((m) =>
      provider === "openai-codex" || NO_TEMPERATURE.has(m.id)
        ? ({ ...m, compat: { ...m.compat, supportsTemperature: false } } as Model<Api>)
        : m,
    )
    .map((m) => {
      const levels = THINKING_LEVELS[m.id];
      if (!levels) return m;
      return { ...m, thinkingLevelMap: { ...m.thinkingLevelMap, ...levels } } as Model<Api>;
    });
}

/** OpenAI's `reasoning_effort` levels, plus the `max` that Claude and Codex models have. */
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * pi-ai stream options that apply an OpenAI-style `reasoning_effort` to a model, mapped the
 * way pi-ai's own `streamSimple` maps a thinking level for each API. The level is first
 * moved to the nearest one the model has, so "none" on a model that always thinks becomes
 * its lowest effort. Models that don't reason (all of Ollama's, here) get nothing.
 *
 * `maxTokens` is the caller's max_tokens: Claude 4.5 and older think within a token budget
 * that has to fit inside it, so those get a raised max_tokens back.
 */
export function reasoningOptions(
  model: Model<Api>,
  effort: ReasoningEffort,
  maxTokens?: number,
): Record<string, unknown> {
  if (!model.reasoning) return {};
  const level = clampThinkingLevel(model, effort === "none" ? "off" : effort);
  if (model.api === "openai-codex-responses") {
    return { reasoningEffort: level === "off" ? "none" : level };
  }
  if (model.api === "openai-completions") {
    // DeepSeek: pi-ai turns thinking on for any level and sends `thinking: disabled` without.
    return level === "off" ? {} : { reasoningEffort: level };
  }
  if (model.api === "google-generative-ai") {
    // Gemini 3 and later think at a named level; the catalog maps some to another name.
    if (level === "off") return { thinking: { enabled: false } };
    const mapped = model.thinkingLevelMap?.[level];
    return { thinking: { enabled: true, level: (mapped ?? level).toUpperCase() } };
  }
  if (model.api !== "anthropic-messages") return {};
  if (level === "off") return { thinkingEnabled: false };
  if ((model.compat as { forceAdaptiveThinking?: boolean } | undefined)?.forceAdaptiveThinking) {
    return { thinkingEnabled: true, effort: anthropicEffort(model, level) };
  }
  const adjusted = adjustMaxTokensForThinking(maxTokens, model.maxTokens, level);
  return {
    thinkingEnabled: true,
    maxTokens: adjusted.maxTokens,
    thinkingBudgetTokens: Math.min(adjusted.thinkingBudget, Math.max(0, adjusted.maxTokens - 1024)),
  };
}

/** Anthropic's effort for a level the model has (pi-ai's mapThinkingLevelToEffort). */
function anthropicEffort(model: Model<Api>, level: Exclude<ModelThinkingLevel, "off">): string {
  const mapped = model.thinkingLevelMap?.[level];
  if (typeof mapped === "string") return mapped;
  return level === "minimal" ? "low" : level;
}

const anthropicOAuth = anthropicProvider().auth.oauth;

/**
 * Exchange an Anthropic (Claude Pro/Max) refresh token. Refresh tokens are single-use:
 * the returned `refresh` replaces the one passed in. Throws on failure; an
 * `invalid_grant` message means the token was already used or revoked.
 */
export async function refreshAnthropicToken(
  refresh: string,
): Promise<{ access: string; refresh: string; expires: number }> {
  if (!anthropicOAuth) throw new Error("pi-ai's Anthropic provider has no OAuth support");
  const next = await anthropicOAuth.refresh(
    { type: "oauth", refresh, access: "", expires: 0 },
    AbortSignal.timeout(30_000),
  );
  return { access: next.access, refresh: next.refresh, expires: next.expires };
}
