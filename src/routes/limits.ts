import { createRoute } from "@hono/zod-openapi";
import { ErrorResponseSchema } from "../schemas/error";
import {
  GeminiBalanceSchema,
  LimitsListSchema,
  LimitsQuerySchema,
  LimitsSchema,
} from "../schemas/limits";

export const limitsRoute = createRoute({
  method: "get",
  path: "/v1/limits",
  operationId: "getLimits",
  summary: "How much of each paid family's allowance is left",
  description:
    "Usage limits for a model (`?model=`) or, without it, every family account-wide. Subscriptions (Claude, GPT via ChatGPT) report windows as percent used plus a reset time; DeepSeek reports its prepaid balance; Gemini's balance is the gateway's own estimate (`estimated: true`), because Google has no API for it; Ollama models are unlimited. The numbers are the whole account's, including use outside the gateway, except Gemini's. Data comes free with chat responses and from each family's account-usage endpoint, cached for a minute. See docs/usage-limits.md.",
  tags: ["Models"],
  request: { query: LimitsQuerySchema },
  responses: {
    200: {
      content: { "application/json": { schema: LimitsSchema.or(LimitsListSchema) } },
      description: "The model's limits, or a list of every family's",
    },
    400: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "A bare model ID more than one provider lists (`ambiguous_model`)",
    },
    404: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Unknown model (`model_not_found`)",
    },
  },
});

export const geminiBalanceRoute = createRoute({
  method: "put",
  path: "/v1/limits/google/balance",
  operationId: "setGeminiBalance",
  summary: "Enter the Gemini account's real balance",
  description:
    "Google has no API for the Gemini balance, so `/v1/limits` estimates it: it starts from the numbers entered here, subtracts what each Gemini request through the gateway costs, and adds the monthly credit on its date. Enter them again whenever AI Studio's Billing page shows something else. See docs/gemini-provider.md.",
  tags: ["Models"],
  request: {
    body: { required: true, content: { "application/json": { schema: GeminiBalanceSchema } } },
  },
  responses: {
    200: {
      content: { "application/json": { schema: LimitsSchema } },
      description: "The Gemini account's limits, counted from the new balance",
    },
    400: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "An amount or date that isn't valid",
    },
  },
});
