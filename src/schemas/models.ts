import { z } from "@hono/zod-openapi";

export const ModelObjectSchema = z.object({
  id: z.string().openapi({
    description:
      "Model ID to request it by: bare when one provider lists it, 'owned_by/model' when several do",
    example: "qwen3:30b",
  }),
  object: z.literal("model").openapi({ description: "Always 'model'" }),
  created: z
    .number()
    .int()
    .openapi({ description: "Unix timestamp of model creation or last modification" }),
  owned_by: z.string().openapi({
    description: "Model provider: 'ollama', 'anthropic', 'openai-codex', 'deepseek', or 'google'",
  }),
  capability: z.enum(["chat", "embedding"]).optional().openapi({
    description:
      "Which inference endpoint serves this model: 'chat' for /v1/chat/completions, 'embedding' for /v1/embeddings",
  }),
  input: z
    .array(z.enum(["text", "image"]))
    .optional()
    .openapi({
      description:
        "What the model reads itself: ['text'] or ['text', 'image']. A text-only chat model still accepts images: the gateway has a vision model describe each one in its place first",
      example: ["text", "image"],
    }),
  context_window: z
    .number()
    .int()
    .optional()
    .openapi({ description: "Maximum context window size in tokens" }),
  max_tokens: z
    .number()
    .int()
    .optional()
    .openapi({ description: "Maximum output tokens per completion" }),
  status: z
    .enum(["ok", "error", "unknown"])
    .optional()
    .openapi({ description: "Validation status: ok, error, or unknown (never validated)" }),
  status_detail: z
    .string()
    .nullable()
    .optional()
    .openapi({ description: "Error message when status is 'error', null otherwise" }),
  validated_at: z
    .string()
    .nullable()
    .optional()
    .openapi({ description: "ISO 8601 timestamp of last validation run, null if never validated" }),
  embedding_dimensions: z.number().int().positive().optional().openapi({
    description:
      "Embedding vector dimension. Populated for embedding models that have validated successfully — lets consumers verify a stored vector(N) column matches at boot.",
  }),
});

export const ModelsResponseSchema = z.object({
  object: z.literal("list").openapi({ description: "Always 'list'" }),
  data: z.array(ModelObjectSchema).openapi({ description: "Array of available model objects" }),
});
