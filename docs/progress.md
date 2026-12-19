# LLM Gateway — Progress

## Dev Tasks

| # | Task | Status | Notes |
|---|------|--------|-------|
| 1 | Project setup | ✅ Done | Hono + Biome + Vitest + tsx, all config files |
| 2 | Zod schemas | ✅ Done | `src/schemas/{error,chat,models,validate}.ts` |
| 3 | Auth module | ✅ Done | `src/services/auth.ts` — Anthropic OAuth chain; Codex JWT, DeepSeek and Gemini API keys as read-only host files (`HostFileCredential`, re-read on change) |
| 4 | Model registry | ✅ Done | `src/services/registry.ts` + `src/lib/ollama.ts` — discover & resolve models |
| 5 | Completion service | ✅ Done | `src/services/completion.ts` — OpenAI ↔ pi-ai translation, Codex system prompt fallback |
| 6 | Routes | ✅ Done | `src/routes/{chat,models,validate}.ts` — OpenAPI route defs with request examples |
| 7 | App + server wiring | ✅ Done | All handlers wired: chat completions, models list (with validation filtering), model validation |
| 8 | Tests | ✅ Done | 23 test files (incl. the opt-in live `codex-go.poc`, `deepseek.poc`, `gemini.poc` and `limits.poc`), 455 fast tests |
| 9 | Model validation | ✅ Done | `src/services/validation.ts` — tests every model with real completion, persists report via the SQLite `model_validation` table (Phase 8 / task 40) |
| 10 | Streaming support | ✅ Done | SSE streaming via `stream: true` — all five backends (Ollama, Anthropic, Codex, DeepSeek, Gemini) |

## What's Working

- `npm run dev` → `:51277`, Swagger UI at `/docs`
- Full request validation with OpenAI-format errors (`message`, `type`, `param`, `code`)
- `POST /v1/chat/completions` → routes to Ollama/Anthropic/Codex/DeepSeek/Gemini via pi-ai, returns OpenAI-format response
- `POST /v1/chat/completions` with `tools` → OpenAI function calling on Claude, GPT (Codex) and Ollama models (`tool_calls` out, `tool` messages back in), streaming included; `tool_choice` honoured per backend
- Gemini's metered API (nine models, `gemini-4-carbon` to `gemini-3.1-flash-lite`) with the key in `~/.gemini-api/api_key`, paid by the Google AI Pro plan's monthly credit; `/v1/limits` estimates the balance, which Google has no API for
- `reasoning_effort` (`none`…`max`) on Claude, GPT, DeepSeek and Gemini models, moved to the nearest level each model has
- DeepSeek's metered API (`deepseek-flash`, `deepseek-v4-pro`) with the key in `~/.deepseek/api_key`; thinking off unless `reasoning_effort`; an empty prepaid balance is 429 `insufficient_quota`
- GPT models through a ChatGPT login (Go plan: `gpt-6-luna`, `gpt-5.6-terra`, `gpt-5.6-luna`; Pro Lite: all 10, `gpt-6.2-sol` and `gpt-6.2-astra` included); a model the plan lacks is a 404 `model_not_found`; `temperature` is dropped for them (the backend rejects it); `max_tokens` caps the output
- Images for a text-only model: each described on its own by the family's vision model (`deepseek-flash` for `deepseek-v4-pro`), in the image's place, cached in SQLite so a conversation's images are described once; `/v1/models` says what each model reads (`input`)
- Streaming usage: `stream_options.include_usage` ends the stream with a usage chunk; `usage` also carries the gateway's `cost_usd`, streamed or not
- Request IDs: a caller's `X-Request-Id` is logged as `request_id` on every line of its request; the gateway's own `req_id` comes back in the `X-Request-Id` response header
- A Claude refusal (safety classifiers) answers 200 with `finish_reason: "content_filter"` + `message.refusal`
- `POST /v1/chat/completions` with `stream: true` → SSE streaming with `chat.completion.chunk` objects, `data: [DONE]` sentinel
- `GET /v1/models` → returns ALL models with `status` (`ok`/`error`/`unknown`), `status_detail`, `validated_at` fields; includes `context_window` and `max_tokens` per model
- `POST /v1/models/validate` → tests every registered model, persists results to the SQLite `model_validation` table (`LLMGW_DB_PATH`, default `~/.llm-gateway/state.db`)
- Model registry discovers Ollama, Anthropic, Codex, DeepSeek models at startup; retired Claude IDs drop out on their retirement date (`RETIRES` in `src/lib/pi.ts`)
- Completion service translates OpenAI ↔ pi-ai (system prompt extraction, message conversion, usage/stopReason mapping)
- Streaming uses pi-ai `stream()` → async generator yields OpenAI chunk JSON → Hono `streamSSE()` writes SSE events
- Codex provider gets default system prompt when none provided
- 404 with `model_not_found` for unknown models (and GPT models the plan lacks), classified backend errors: 400 `context_length_exceeded` / `invalid_input`, 429 `rate_limit_exceeded`, 500 `server_error`
- Streaming errors sent as SSE error events before stream closes
- Image processing pipeline: `image_url` content parts → load (HTTPS/data URI) → preprocess (resize, compress, format convert) → pi-ai `ImageContent`
- `ImageLoadError` returns 400 `invalid_request_error` (not 500) in both streaming and non-streaming paths
- Ollama `num_ctx` injection: configurable via `OLLAMA_NUM_CTX` env var (default 32768), replaces Ollama's wasteful ~4096 default
- SQLite-backed state: `src/lib/db.ts` opens `LLMGW_DB_PATH` at startup and runs schema migration. Tables: `credentials_chain` (provider PK), `model_validation` (model PK), `meta` (validation batch ISO). WAL journal.
- 348 unit tests passing (fast), 0 lint errors, 0 lint warnings
- `npm run test:fast` for dev iteration (~2s), `npm test` for full e2e validation against live Ollama, `npm run test:codex-poc` for a live check of the ChatGPT login (20/20), `npm run test:deepseek-poc` for DeepSeek (14/14)

## Post-Phase-8 cleanup (done in follow-up commits)

- **Legacy JSON import path dropped.** `importLegacyJson` and friends in `src/lib/db.ts`, plus `ANTHROPIC_CACHE_PATH` / `VALIDATION_FILE_PATH` in `src/config.ts`, were migration scaffolding. The k3s PVC started fresh, the import already silently no-op'd, and the path is functionally dead. Removed: ~70 lines of code, 7 tests, 2 env vars. **221 unit tests pass** (down from 228 — exactly the dropped legacy-import tests).
- **`llmgw` CLI retired.** Compose-era deploy CLI. Under GitOps the `start/stop/restart/status/rebuild` commands are owned by ArgoCD or k8s; `logs` is replaced by Loki; `version` is trivial. `update` is replaced by Dependabot (`.github/dependabot.yml` — weekly PRs for npm/Docker/GHA, pi-ai grouped separately so new model IDs land in one focused PR). `deploy/llmgw` + `~/.local/bin/llmgw` symlink removed.
- **Swagger/landing-page URLs point at the cluster.** `src/app.ts` OpenAPI `servers:` now lists `http://llmgw.arch.local` first, `localhost:51277` second (dev). `src/config.ts` `APP_DESCRIPTION` Python example uses the cluster URL. `src/index.ts` startup log drops the misleading `docs_url` field.
- **Bug fix: `/v1/models/validate` now refreshes Anthropic before iterating.** Latent since Phase 6: `validateAllModels` called pi-ai's `complete()` with the cached `resolved.apiKey`, but only the chat-completions route handler in `src/app.ts` called `ensureAnthropicFresh()`. Compose-era container recycling kept the token fresh enough that validation never saw a stale one; under k3s the pod stays up indefinitely + the PVC carries the chain across rolls, so a ~9h-old expired access token caused every Anthropic model to return `unexpected stopReason: error` on validation while chat completions kept working (lazy refresh kicked in there). Fix: `validateAllModels` now awaits `ensureAnthropicFresh()` once up-front (wrapped in try/catch — a refresh failure logs `validation.refresh_failed` and continues so non-Anthropic results still ship). **2 new tests in `tests/validation.test.ts`** covering the call and the warning path. 223 unit tests pass.

## What's Next

**Phase 12 is complete**: `provider/model` IDs ([model-ids.md](model-ids.md)). **Phase 13 is complete**: `GET /v1/limits` ([usage-limits.md](usage-limits.md)). **Phase 11 is complete**: DeepSeek's API models (see below and [deepseek-provider.md](deepseek-provider.md)). **Phase 10 is complete** (backlog #8): GPT via ChatGPT Go in production, verified on the cluster (30 models `ok`, the 4 GPT models the plan lacks `error` with the reason; 85/85 live checks). **Phase 9 is complete**: Claude 5 models and OpenAI tool calling (see below). **Phase 8 is complete** — the gateway runs on k3s, ArgoCD watches arch-infra, GHA closes the GitOps loop. After a stability bake (a few days), delete `deploy/compose.yaml` to retire the last compose-era artifact. Keep `deploy/Dockerfile` (still used by GHA).

Next likely targets, in priority order:
1. **Bake** the new deployment. Let it run for ≥ 2-3 days under normal use and watch Grafana/Loki for unexpected errors before pruning compose.
2. **Multi-stage Docker build** — current image is ~789MB because `better-sqlite3` leaves ~330MB of `node_modules/*/build/` intermediates. A copy-from builder stage would reclaim most of it. Plan-only follow-up.
3. ~~**Stale Dependabot PRs**~~ — done 2026-11-02: all 16 (#1, #3–#5, #24, #30–#40) landed together in one verified PR — Node 26 base image (and CI), better-sqlite3 13, TypeScript 7, Vitest 5, `@hono/node-server` 2, Biome 2.6.4, GHA actions bumps, and minors. Checked: image built and smoke-tested on Node 26, full suite, both live suites.
4. **Reasoning gaps** (backlog #10) — Ollama models never reason through the gateway (`reasoning: false` for all), non-streaming responses drop the reasoning text, and there's no client auth (DeepSeek spend is capped only by its prepaid balance).
5. **Codex token lapse** — the gateway reads the host's `auth.json` and never refreshes it (refresh tokens are single-use; refreshing would log the host's VS Code ChatGPT extension out). If Codex goes unused on the host for 10 days the token lapses; the fix then is a container-private chain on a dedicated `codex login` (backlog #8, item 2b).

See [k3s-migration/01-PLAN.md](k3s-migration/01-PLAN.md) for the full Phase 8 reference if anything needs a re-deploy.

## Reference Docs

- [dev-plan.md](dev-plan.md) — Phase 1 plan (complete)
- [openai-chat-completions-spec.md](openai-chat-completions-spec.md) — request/response fields
- [ollama-openai-compatibility-spec.md](ollama-openai-compatibility-spec.md) — Ollama compat matrix
- [openai-error-spec.md](openai-error-spec.md) — error format + gateway error mapping
- [openai-vision-spec.md](openai-vision-spec.md) — vision API facts, pi-ai behavior, OpenClaw fallback policy
- [openai-embeddings-spec.md](openai-embeddings-spec.md) — embeddings API spec + Ollama passthrough + routing decisions (Phase 5; written before route implementation)
- [structured-logging-spec.md](structured-logging-spec.md) — Phase 7 logging contract: universal JSON shape, pino, field conventions, migration plan
- [image-processing-plan.md](image-processing-plan.md) — full image processing architecture plan
- [llmgw-embeddings-hotfix.md](llmgw-embeddings-hotfix.md) — embeddings hotfix handoff (Phase 5)
- [llmgw-anthropic-auth-hotfix.md](llmgw-anthropic-auth-hotfix.md) — Anthropic auth hotfix handoff (Phase 6)
- [k3s-migration/01-PLAN.md](k3s-migration/01-PLAN.md) — Phase 8 detailed migration plan (manifests, GHA, cutover)
- [k3s-migration/02-K3S_REFERENCE.md](k3s-migration/02-K3S_REFERENCE.md) — k3s cluster reference (what's deployed, conventions, common ops)
- [k3s-migration/03-SESSION_MEMO.md](k3s-migration/03-SESSION_MEMO.md) — Phase 8 locked decisions

## Phase 2: Image Processing

Three phases, built incrementally. See [image-processing-plan.md](image-processing-plan.md) for full architecture, [openai-vision-spec.md](openai-vision-spec.md) for research facts.

### Phase 2.1 — Image Preprocessing + Pass-through

Core pipeline: accept images, preprocess, pass to pi-ai. Vision models work; non-vision models silently ignore (pi-ai default).

| # | Task | Status | Notes |
|---|------|--------|-------|
| 11 | Update `MessageSchema` to accept `string \| ContentPart[]` | ✅ Done | Schema union type, `extractTextContent` helper, `buildContext` handles array content, image_url parts filtered (task 14). |
| 12 | Image loader: resolve inputs to buffers | ✅ Done | `src/services/image/load.ts` — data URI decode, HTTPS fetch (timeout, size cap, SSRF protection), MIME detection from magic bytes. 31 tests in `tests/image-load.test.ts`. |
| 13 | Image preprocessor with `sharp` | ✅ Done | `src/services/image/preprocess.ts` — resize, compress, EXIF fix, HEIC→JPEG, WebP conversion, alpha-aware PNG/JPEG grid search, `detail` param support. 15 tests in `tests/image-preprocess.test.ts`. |
| 14 | Integrate pipeline into completion route | ✅ Done | `buildContext` async, `processImagePart` helper, `Promise.all` preserves order, `ImageLoadError` → 400 in both streaming/non-streaming. 5 new tests in `completion.test.ts`. |

### Phase 2.2 — Vision Fallback + Ollama Vision Detection

When target model doesn't support images, describe via a vision model first. Fix Ollama models hardcoded to `input: ["text"]` — critical because pi-ai strips images when `model.input` lacks `"image"`, breaking both direct vision and the fallback chain for Ollama-only setups.

| # | Task | Status | Notes |
|---|------|--------|-------|
| 15 | Fallback model config | ✅ Done | Family-first + general fallback. Per-family vision model (ollama→`qwen3-vl:8b`, anthropic→`claude-haiku-4-5`, openai→`gpt-4o-mini`) then general chain. All env-var overridable. Config in `src/config.ts`. |
| 16 | Vision fallback service | ✅ Done | `src/services/image/fallback.ts` — `applyVisionFallback()` intercepts non-vision models, describes images via family-first + general chain fallback, replaces image parts with text. `VisionFallbackError` → 502 in both streaming/non-streaming. Integrated into `createCompletion` + `createStreamingCompletion`. |
| 17 | Unit tests for vision fallback | ✅ Done | `tests/vision-fallback.test.ts` — 20 tests covering skip paths, fallback model selection (family-first + general chain), image description & replacement, truncation, error handling. |
| 19 | Detect Ollama vision models | ✅ Done | `fetchModelCapabilities()` calls `/api/show` per model, detects `"vision"` capability, extracts `context_length` from `model_info`. `buildOllamaModel` sets `input: ["text", "image"]` for vision models. |
| 20 | Tests for Ollama vision detection | ✅ Done | `tests/ollama.test.ts` — 16 tests (fetchModelCapabilities, extractContextLength, buildOllamaModel). 3 new integration tests in `tests/registry.test.ts`. |
| 18 | E2E tests for image pipeline | ✅ Done | 13 tests: direct vision (data URI + HTTPS URL × 4 backends), vision fallback (Ollama text-only), streaming vision, error handling (invalid data URI). |

## Phase 3: Context Window Management

Research complete. See [context-window-test-results.md](context-window-test-results.md) for full test data.

**Background**: LLM models have finite context windows. Anthropic/Codex reject overflows with errors; Ollama silently truncates. Our gateway currently swallows all pi-ai `stopReason: "error"` responses, and Ollama's default `num_ctx` (~4096) wastes 97%+ of model capacity. The `/v1/models` endpoint doesn't expose `contextWindow` or `maxTokens`, leaving clients blind.

| # | Task | Status | Notes |
|---|------|--------|-------|
| 21 | Fix gateway error swallowing | ✅ Done | `BackendError` class in `src/errors.ts`. `throwIfBackendError()` in completion service classifies errors: `isContextOverflow()` → 400, rate limit regex → 429, fallback → 500. Both streaming and non-streaming paths. 7 new tests. |
| 22 | Add `OLLAMA_NUM_CTX` config | ✅ Done | `OLLAMA_NUM_CTX` env var (default 32768) in `src/config.ts`. Injected via pi-ai `onPayload` callback in `buildOptions()` for Ollama providers. 2 new tests in `completion.test.ts`. |
| 23 | Expose `contextWindow` and `maxTokens` in `/v1/models` | ✅ Done | `context_window` and `max_tokens` added to `ModelObjectSchema` (optional ints). `listModels()` maps pi-ai `contextWindow`/`maxTokens` to snake_case. 1 new test in `app.test.ts`. |

## Phase 4: Provider Expansion & Tooling

See [backlog.md](backlog.md) for full details and research notes.

| # | Task | Status | Notes |
|---|------|--------|-------|
| 24 | Replace llava with qwen3-vl:8b as default vision fallback | ✅ Done | Changed `VISION_FALLBACK_OLLAMA` and `VISION_FALLBACK_GENERAL` defaults from `llava` to `qwen3-vl:8b` in `src/config.ts`. Updated Swagger example, CLAUDE.md docs, and vision-fallback tests. |
| 25 | Enrich /v1/models with validation status | ✅ Done | `ModelObjectSchema` gains `status`, `status_detail`, `validated_at`. App handler enriches ALL models instead of filtering. 3 new tests in `app.test.ts`. |
| 26 | `llmgw update` — dependency update pipeline | ✅ Done | CLI subcommand: `npm outdated` → `npm update` → `npm test` → rebuild or rollback. Full dep scope. |
| 27 | Add Gemini provider support | ✅ Done | Fourth backend via pi-ai `google-gemini-cli`. Auth from `~/.gemini/oauth_creds.json` (OAuth token refresh + projectId via `loadCodeAssist` API). Config, auth, registry, vision fallback, route examples, unit + e2e tests all updated. |

## Phase 5: Embeddings Support

Hotfix surfaced from a homenews semantic-search debugging session. See [llmgw-embeddings-hotfix.md](llmgw-embeddings-hotfix.md) for the original handoff (POC logs, debugging context) and [backlog.md](backlog.md#5-embeddings-hotfix--add-post-v1embeddings--per-capability-validation) for scope.

**Background**: `POST /v1/embeddings` does not exist (404). The validator also POSTs chat-completions to embedding models, producing false-positive `error` states. Both bugs are visible against `bge-m3:latest`, `qwen3-embedding:0.6b`, `nomic-embed-text:latest`. All three work natively against Ollama's OpenAI-compatible endpoint.

**Workflow** (research → spec → implementation → tests, matching the precedent set by `openai-chat-completions-spec.md` + `openai-vision-spec.md`):

1. **Research** the OpenAI `/v1/embeddings` standard (request/response schema, batch input, encoding_format, dimensions param, error envelope, streaming behavior — embeddings don't stream).
2. **Write `docs/openai-embeddings-spec.md`** as the canonical reference (request fields, response fields, status codes, gateway-specific decisions like routing-by-`owned_by`).
3. **Probe Ollama** `/v1/embeddings` against all three local embedders (`bge-m3:latest`, `qwen3-embedding:0.6b`, `nomic-embed-text:latest`) — confirm exact response shape, dimensions, batch behavior, error format. Append findings to the spec doc.
4. **Implement** schemas + route + service per the spec.
5. **Validator dispatch** by capability so embedders stop showing as false-positive `error`.
6. **Unit + e2e tests** mirroring the spec doc's example requests.
7. **Swagger** `/docs` exposes the new route via `@hono/zod-openapi` automatically once the route is registered with examples.

| # | Task | Status | Notes |
|---|------|--------|-------|
| 28 | Tag models with `capability` at registry discovery | ✅ Done | `Capability = "chat" \| "embedding"` in `src/services/registry.ts`. `OllamaModelCapabilities` extended with `supportsEmbedding`/`supportsCompletion` (read from Ollama `/api/show` `capabilities` array). `fetchOllamaModels()` now returns `{ model, capabilities }[]`. `ResolvedModel` and `listModels()` carry `capability`. Anthropic/Codex/Gemini hardcoded `"chat"`. New: `bge-m3:latest` registry test, embedding/completion/hybrid tests in `ollama.test.ts`. Vision is intentionally `chat` (still routes to chat completions). |
| 29a | **Research**: write `docs/openai-embeddings-spec.md` | ⏳ Planned | Capture the OpenAI `/v1/embeddings` standard from `platform.openai.com/docs/api-reference/embeddings`: request fields (`model`, `input` string-or-array, `encoding_format`, `dimensions`, `user`), response shape (`object: "list"`, `data[]` with `{object, index, embedding}`, `model`, `usage{prompt_tokens, total_tokens}`), error envelope, status codes. Section "Gateway Decisions" records: route-by-`owned_by` (ollama passthrough; anthropic/codex/gemini → 501), batch-input handling (passthrough), encoding_format (passthrough — Ollama supports both `"float"` and `"base64"`), dimensions param (passthrough; only some models honor it). |
| 29b | **POC**: probe Ollama against `bge-m3` / `qwen3-embedding` / `nomic-embed-text` | ✅ Done | All 3 embedders confirmed byte-for-byte OpenAI-compatible at expected dims (1024/1024/768). Batch input, base64 encoding, `dimensions` truncation all work. Error path: Ollama returns `type: "not_found_error"` + `code: null` on unknown model — diverges from our envelope, so route handler must rewrap. `dimensions` works on bge-m3 (broader than OpenAI spec implies — don't gate it). POC log appended to `docs/openai-embeddings-spec.md`. |
| 29c | Schemas + route + service | ✅ Done | `src/schemas/embeddings.ts` — Zod request (model, input string-or-array, encoding_format, dimensions, user) + response (object/data/model/usage). Token-array inputs intentionally excluded since Ollama rejects them; cleaner 400 at our layer. `src/services/embeddings.ts` — `createEmbedding(resolved, body)` with provider gate (501 `provider_unsupported` for non-ollama), capability gate (400 `wrong_capability` for non-embedding models), fetch passthrough to `${OLLAMA_BASE_URL}/v1/embeddings`, BackendError mapping for upstream 400/404/429/5xx + network failures. `src/routes/embeddings.ts` — createRoute with 5 example bodies (single, batch, base64, dimensions, alt model) and full error responses. `src/app.ts` — registered handler (with mirror gate on `/v1/chat/completions` for embedding-capability models), Embeddings OpenAPI tag added. `src/errors.ts` — BackendError accepts optional `cause` for error chaining. **17 new unit tests** in `tests/embeddings.test.ts` covering all gates + passthrough + upstream error mapping. **185 unit tests pass** (up from 168). |
| 30 | Per-capability validation | ✅ Done | `src/services/validation.ts` split into `validateChatModel` (existing pi-ai `complete()` flow) + `validateEmbeddingModel` (new — calls `createEmbedding(resolved, {input:"test"})`, fails on empty/zero-length vector, records `embeddingDim` on success). `validateSingleModel` dispatches by `resolved.capability`. `createEmbedding()` now accepts an `EmbeddingsOptions { signal? }` for AbortSignal-based timeouts. `embeddingDim?: number` added to `ModelValidationResultSchema`. **14 new unit tests** in `tests/validation.test.ts` covering both paths. After deploy, `/v1/models/validate` will promote `bge-m3:latest`, `qwen3-embedding:0.6b`, `nomic-embed-text:latest` from false-positive `error` → `ok` with their dimensions recorded. **200 unit tests pass** (up from 185). |
| 31 | Expose `embedding_dimensions` in `/v1/models` | ✅ Done | `embedding_dimensions?: number` added to `ModelObjectSchema`. `/v1/models` handler populates it from `result.embeddingDim` (set by task 30's validator). Spread is conditional — chat models never carry the field even when validated. New test in `tests/app.test.ts` verifies bge-m3 → `embedding_dimensions: 1024`, qwen3:30b → undefined. **201 unit tests pass.** |
| 32a | Unit tests | ✅ Done | `tests/embeddings.test.ts` (18 tests via `vi.stubGlobal('fetch')`) — provider gates × 4, capability gate × 2, happy passthrough + signal × 6, upstream error mapping × 6. `tests/validation.test.ts` (14 tests) — chat path × 6 + embedding path × 8. Tests added in commits 473c6ab and 214298e. |
| 32b | E2E tests | ✅ Done | New "phase 5: embeddings" block in `tests/e2e.test.ts` with 11 tests: registry tags bge-m3 as embedding capability, single string input (1024-dim), batch input (3 vectors × 1024), encoding_format=base64, dimensions=512 truncation, anthropic embedding → 501, ollama chat-model embedding → 400 wrong_capability, embedder used at /v1/chat/completions → 400, unknown model → 404, validator end-to-end (status:'ok' + embedding_dimensions:1024 surfaced on /v1/models). All 11 pass against live Ollama. |

## Phase 6: Anthropic Auth Hotfix

Production gateway returns `Connection error.` for Anthropic streaming completions. Two stacked bugs: Docker single-file bind-mount inode-pins to a stale token, and `loadAnthropicCredentials()` never actually calls `refreshAnthropicToken()` — the 30-min cron only re-reads the frozen file. See [llmgw-anthropic-auth-hotfix.md](llmgw-anthropic-auth-hotfix.md) for full root-cause and architecture.

**Architecture**: container becomes its own OAuth client — seed from host file once, then maintain an independent refresh-token chain in a writable container volume. Drop the cron; replace with lazy refresh + single-flight mutex on the request path (what the Claude CLI itself does).

| # | Task | Status | Notes |
|---|------|--------|-------|
| 33 | `deploy/compose.yaml`: directory bind-mount + reuse writable volume | ✅ Done | `~/.claude:/home/node/host-claude:ro` (directory, not file) — same for `~/.codex`. Cache lives in existing `~/.llm-gateway` volume. New env vars: `ANTHROPIC_SEED_PATH`, `ANTHROPIC_CACHE_PATH`. `CODEX_CREDENTIALS_PATH` repointed at `host-codex/auth.json`. |
| 34 | `src/services/auth.ts`: container-private cache + lazy refresh + mutex | ✅ Done | New `AnthropicCredsState` (access/refresh/expires), `readAnthropicFile`/`writeAnthropicCache` helpers. `loadAnthropicCredentials()` prefers cache; falls back to seed + immediate `performAnthropicRefresh()`. Public `ensureAnthropicFresh()` checks `expires - ANTHROPIC_REFRESH_SKEW_MS` (default 60s), single-flight via `anthropicRefreshInFlight` promise. Drops `CREDENTIAL_REFRESH_INTERVAL_MS` from `src/config.ts`; adds `ANTHROPIC_SEED_PATH`, `ANTHROPIC_CACHE_PATH`, `ANTHROPIC_REFRESH_SKEW_MS`. |
| 35 | `src/index.ts`: drop the `setInterval` cron | ✅ Done | Removed the 30-min cron block and `CREDENTIAL_REFRESH_INTERVAL_MS` import. Bootstrap `loadCredentials()` still runs once at startup. |
| 36 | Route handler: call `ensureAnthropicFresh()` before resolving Anthropic models | ✅ Done | `src/app.ts` chat completions handler: when `resolved.provider === "anthropic"`, awaits `ensureAnthropicFresh()`, then re-resolves so `resolved.apiKey` carries the fresh token. Refresh errors return 500 with `anthropic_auth_failed` code. |
| 37 | Tests | ✅ Done | `tests/auth.test.ts` rewritten with `vi.mock` partial of `refreshAnthropicToken`: cache bootstrap (no refresh), seed bootstrap + immediate refresh + cache write-through, seed without refresh_token rejected, fresh-token skip, expired refresh, safety-skew refresh, single-flight mutex (10 concurrent → 1 refresh), refresh write-through, no-op when unavailable, mutex clears on error. `tests/registry.test.ts` updated to use `anthropicSeedPath`/`anthropicCachePath` (cache path so no refresh fires) and adds `refreshToken` to fixture. **168 unit tests pass.** |

**Out of scope (follow-ups)**: Codex lazy refresh via `refreshOpenAICodexToken`, Gemini write-to-cache instead of host file. Both are architecturally identical to the Anthropic fix but not currently breaking production.

## Phase 7: Structured Logging

Migrate from 29 ad-hoc `console.log/warn/error` calls to JSON-per-line structured logging via `pino`. Adds per-request access logs (currently absent — can't tell which request failed without instrumenting the handler). Universal JSON shape works against Loki today, ELK/Datadog/Splunk tomorrow with no app changes. See [structured-logging-spec.md](structured-logging-spec.md) for the full contract (field naming, level taxonomy, migration mapping, what we don't implement).

**Architecture**: app writes JSON-per-line to stdout only. Docker captures via its existing log driver. Promtail (separate observability stack, out of scope for this phase) tails Docker's capture and ships to Loki. App stays portable — same code works under systemd, Kubernetes, Nomad.

| # | Task | Status | Notes |
|---|------|--------|-------|
| 38 | Spec doc — universal JSON shape, pino choice, migration mapping | ✅ Done | `docs/structured-logging-spec.md` written. Locks the contract: required fields (`time`, `level`, `msg`, `service`, `version`), conventions (`event` namespace, `*_ms` durations, `err` for Errors), level taxonomy, what we explicitly don't implement (file output, transports, alerting). |
| 39a | Logger module + LOG_LEVEL config | ✅ Done | `src/lib/logger.ts` exports configured `pino` instance with `service`/`version` base fields and ISO timestamps. `LOG_LEVEL` env var added to `src/config.ts` (default `"info"`). Deps: `pino@^10.3.1`, `pino-pretty@^13.1.3`. |
| 39b | Migrate 29 `console.*` sites to structured `log.*` calls | ✅ Done | All 29 sites converted across `src/services/auth.ts` (18), `src/lib/ollama.ts` (4), `src/services/validation.ts` (4), `src/services/registry.ts` (1), `src/index.ts` (2). Bracketed `[auth]` strings became `event: "auth.*"` fields; template-string values became typed fields; caught errors became `err` field (auto-serialized by pino). Zero remaining `console.*` calls in `src/`. |
| 39c | Hono request-logging middleware | ✅ Done | `app.use("*")` middleware in `src/app.ts` emits `event: "http.request"` per request with `req_id` (UUID), `method`, `path`, `status`, `latency_ms`. Skip list excludes `/`, `/docs`, `/openapi.json`. `req_id` set on Hono context for handler-level trace stitching. `OpenAPIHono<{ Variables: { req_id: string } }>` typed accordingly. |
| 39d | `deploy/compose.yaml` log size cap | ✅ Done | `logging.driver: json-file` with `max-size: 10m`, `max-file: 5` added. 50MB cap on the host's per-container log directory; rotation handled by Docker. Promtail tails all rotation files so capping doesn't lose downstream history. |
| 39e | Tests | ✅ Done | `tests/logger.test.ts` (5 tests) — module export, config (base fields/level threshold/Error serialization/ISO timestamps) using a parallel pino instance with captured stream (production logger writes via fd1, bypassing process.stdout.write). `tests/app.test.ts` middleware suite (4 tests) — `vi.mock`-spied `log.info` to assert one line per request, status passthrough, skip list, unique req_id. **210 unit tests pass total** (was 201). |

**Out of scope (separate later phases)**:
- Loki + Promtail + Grafana deployment as a separate `~/agentic/observability/` stack — multi-app concern, not specific to llmgw. _(Superseded by Phase 8 — observability stack is already running in the k3s cluster as `observability-loki` / `observability-grafana` / `observability-alloy`. Once llmgw lands in `namespace: llmgw`, Alloy scrapes pod stdout into Loki automatically with no app changes.)_
- Prometheus metrics + dashboards — different problem (numbers vs events); add when we want trend graphs/alerts.
- OpenTelemetry — overkill for a single-service gateway; revisit if multi-service tracing matters.

## Phase 20: Gemini Provider (0.10.0)

Google's Gemini models through an AI Studio API key, paid by the $10 of Google Cloud credit a month that comes with Google AI Pro. Facts and decisions: [gemini-provider.md](gemini-provider.md).

| # | Task | Status | Notes |
|---|------|--------|-------|
| 94 | Key, registry, pi-ai wrapper | ✅ Done | `~/.gemini-api/api_key` as a `HostFileCredential`; nine models (`offered`, `GEMINI_LEFT_OUT`); `reasoning_effort` as a thinking level; thought signatures kept and put back, so tool calls round-trip; `errorText`; a reply capped at a third of the model's maximum by default |
| 95 | Completions and validation | ✅ Done | 402 → 429 `insufficient_quota`; forced tools via `ANY`; filtered answers and prompts → `content_filter`; validation thinks its least with 1,024 tokens of room |
| 96 | Estimated balance | ✅ Done | `PUT /v1/limits/google/balance`, `/v1/limits` with `estimated: true`; every call counted through `observeCalls`, hung-up ones too; the monthly credit, its expiry and the prepaid money's; announced price changes |
| 97 | Chart, model watch, docs | ✅ Done | `~/.gemini-api` mounted read-only; Gemini in the daily model watch; backlog #4 closed |

- **Checked:** 455 fast tests (47 new), lint and `tsc` clean. `npm run test:gemini-poc`: all 15 live checks pass, all nine models validate. The first run had one failure, a runaway `gemini-3.1-pro-preview` call (about $0.80 of that run's $0.90), which is why replies are now capped; that check passed when rerun. Full suite without the Claude login: 546 pass, 9 fail; 8 of them need that login and fail the same on `main`, and one Ollama request timed out and passed when rerun.
- **Not checked:** Google's real 402 (the mapping is tested against a fake one), and the estimate against a Google bill.

## Phase 19: Daily Model Watch

New models used to wait for Dependabot's Monday pi-ai PR and a manual merge: GPT-6.3 Astra (`gpt-6.3-astra`, pi-ai 1.10.0, 2026-12-11) came out four days after the last Dependabot run. Now new Claude, GPT and DeepSeek models land on their own the day pi-ai lists them, and models pi-ai drops are delisted the same way.

| # | Task | Status | Notes |
|---|------|--------|-------|
| 91 | `.github/workflows/model-watch.yml` | ✅ Done | Daily at 14:37 UTC, and `gh workflow run model-watch.yml`. If npm has a newer pi-ai, `scripts/model-watch.ts` snapshots what `getModels` registers for the three families before and after installing it (retirements and catalog corrections applied) and diffs them. **New or removed models →** lint, `tsc --noEmit`, `test:fast`; on success, a patch version bump committed to `main` as `github-actions[bot]` (the diff in the message), then `gh workflow run build.yml`, because a push made with `GITHUB_TOKEN` starts no workflow, while a `workflow_dispatch` does. **Failing checks →** nothing pushed; the run fails and opens one issue per release. **Neither →** nothing (a changed catalog entry alone doesn't count); Dependabot's weekly PR still covers that release. The new pod builds its list from pi-ai's catalog at boot (`loadRegistry`), so a dropped model is delisted and 404s as `model_not_found`. The repo doesn't let Actions open PRs, so there is no PR step. |
| 92 | `build.yml` deploys on `workflow_dispatch` | ✅ Done | `build-and-deploy` ran only on `push`, so `gh workflow run build.yml` (documented as a forced rebuild) only ran the tests. Now any non-PR run on `main` deploys. |
| 93 | `scripts/` linted | ✅ Done | Biome `includes` and the `lint`/`lint:fix`/`format` scripts cover `scripts/`. `tests/model-watch.test.ts`: snapshot matches `getModels`, added/removed/changed detection, the headline that triggers the upgrade, the summary text. |

- **Checked:** 408 fast tests (6 new), lint and `tsc` clean. The workflow's steps run locally, verbatim, on a copy of the branch against the real pi-ai 1.10.0: the diff found exactly `gpt-6.3-astra` (no removed or changed entries); lint, `tsc` and 406 tests passed on 1.10.0; the commit step produced `chore(deps): pi-ai 1.10.0, new models gpt-6.3-astra (0.9.2)` touching only `package.json` and `package-lock.json` (push and dispatch left out). Rerun on 1.10.0, it stopped at "newest release". The issue step was only syntax-checked.

## Phase 18: pi-ai 1.8 (0.9.1)

A check of each paid family on 2026-12-04 found no new models: Anthropic `/v1/models` (newest still Fable 5.2), Codex `/backend-api/codex/models` (the same 10, plus the hidden `gpt-reserve` and `codex-auto-review`) and DeepSeek `/models` (still `deepseek-flash` and `deepseek-v4-pro`) all match pi-ai's catalog. 1.8.0 replaces Dependabot's 1.7.0 (#65).

| # | Task | Status | Notes |
|---|------|--------|-------|
| 89 | pi-ai 1.6.0 → 1.8.0 | ✅ Done | No new Claude, GPT or DeepSeek IDs; 1.8 drops the retired `claude-sonnet-4-5` (+ `-20250929`). No change to what `src/lib/pi.ts` imports. What reaches the gateway: Anthropic tool schemas keep their `$schema` (Draft 7 tuples no longer 400); `onResponse` also fires for HTTP error responses, so a Claude 429's rate-limit headers now update `/v1/limits` (headers without them are ignored, as before); the Anthropic and Codex SSE parsers are rewritten onto one shared decoder; GPT-6 reasoning effort is pinned to the requested level (the `medium` bug needed a mid-session level change, which a stateless gateway never sends). DeepSeek mid-conversation system messages changed form, but the gateway sends only one leading system prompt. |
| 90 | `RETIRES` → Opus 4.5 | ✅ Done | Anthropic deprecated `claude-opus-4-5-20251101` (and the undated `claude-opus-4-5`) on 2026-11-23, retiring 2027-01-22; pi-ai 1.8 still lists both, so they replace Sonnet 4.5 in `RETIRES`, and the retirement test moves to them. `NO_TEMPERATURE` (Fable 5) and `THINKING_LEVELS` (V4 Pro `low`) are still needed on 1.8. |

- **Checked:** 402 fast tests, lint and `tsc` clean. Live, 2026-12-04: Claude through `src/lib/pi.ts` with the host's current token, never refreshed — `claude-fable-5-2` with a temperature, `claude-sonnet-5-5` streamed with `reasoning_effort` (`onResponse` saw the unified rate-limit headers), `claude-haiku-5-5` called a tool with a Draft 7 tuple schema. `test:deepseek-poc` 17/17. `test:codex-poc` 19/20: the refused-model 404 test has nothing to refuse on Pro Lite (as on 0.9.0; #50 makes it skip). Full suite with `ANTHROPIC_SEED_PATH=/nonexistent`: 494 pass; the 8 Claude e2e cases 404 with no Claude login, as on 0.9.0. Deployed as `bcd42b7` (#69). On the cluster: 38 models (16 Claude, 10 GPT, 2 DeepSeek, 10 Ollama), `claude-sonnet-4-5` gone, `claude-opus-4-5` still listed; `/v1/models/validate` 37/38 on the first run (`claude-haiku-5-5` "empty response", see the backlog's watch list), 38/38 on a rerun two minutes later.

## Phase 17: New Models — pi-ai 1.6 (0.9.0)

A check of each paid family on 2026-11-23: what the provider's own model list offers, against pi-ai's catalog. The gateway registers whatever pi-ai's catalog lists, so new models arrive with a pi-ai bump. 1.6.0 replaces Dependabot's 1.5.0 (#54).

| # | Task | Status | Notes |
|---|------|--------|-------|
| 86 | New model IDs | ✅ Done | pi-ai 1.4.0 → 1.6.0 adds `claude-fable-5-2` (1.5.1), `gpt-6.1-terra` (1.5.0), `gpt-6.2-sol` and `gpt-6.2-astra` (1.6.0). The providers' own lists match: Anthropic `/v1/models` (newest: Fable 5.2, 2026-11-09), Codex `/backend-api/codex/models` (plus two hidden IDs, `gpt-reserve` and `codex-auto-review`, left out), DeepSeek `/models` (still only `deepseek-flash` and `deepseek-v4-pro`). All four are vision models, so no fallback changes. |
| 87 | Catalog corrections | ✅ Done | pi-ai 1.5.1 flags `claude-sonnet-5` as refusing temperature, so `NO_TEMPERATURE` keeps only `claude-fable-5`. Fable 5.2 answered with a temperature (live), so it isn't added. `THINKING_LEVELS` (V4 Pro `low`) and `RETIRES` (Sonnet 4.5, 2026-11-30) are still needed. |
| 88 | Codex `max_tokens` | ✅ Done | pi-ai 1.6 sends it as `max_output_tokens` (at least 16); 1.4 dropped it. Live, `gpt-6-luna` stopped at 20 tokens with `length`. The OpenAPI description no longer says it's ignored. The 32-token validation probe still answers on every GPT model. |

- **Checked:** 402 fast tests (2 new), lint and `tsc` clean. Live, 2026-11-23: `claude-fable-5-2` answered with and without a temperature (called directly with the host's current Claude token, never refreshed). `test:codex-poc` 19/20: the login is on Pro Lite now, where every model answers, so the refused-model 404 test has nothing to refuse (#50 makes it skip); the gateway's own validation reported all 10 GPT models `ok`. `test:deepseek-poc` 16/17: the two-image test got "Red, indigo." and then "Red, white." for red + blue. The describer's request to DeepSeek is byte-identical on pi-ai 1.4 and 1.6 (captured offline), so that's the model's answer, not the bump. Full suite with `ANTHROPIC_SEED_PATH=/nonexistent`: 493 pass; the 8 Claude e2e cases 404 with no Claude login, and the first Ollama request timed out on a cold load (passes on rerun).

## Phase 16: Cost and Request IDs for Callers (0.8.0)

From homestorm's first full meeting test on the cluster (2026-11-08): every message's cost was empty, and its log lines couldn't be matched to the gateway's. homestorm already reads both; the gateway didn't send them.

| # | Task | Status | Notes |
|---|------|--------|-------|
| 84 | `cost_usd` in `usage` | ✅ Done | `toUsage()` in `src/services/completion.ts` adds `cost_usd`, the same number as the `completion.usage` log line (pi-ai's, from list prices, to a millionth of a dollar), so it's in a plain response and in a stream's usage chunk. Not OpenAI's field; clients that don't know it ignore it. Real spend for DeepSeek; for a subscription (Claude, GPT through ChatGPT) the API-price equivalent, so a caller should treat it as spend only for metered models. |
| 85 | Request IDs, as mcpgw does | ✅ Done | The caller's `X-Request-Id`, if it looks like an ID (`[A-Za-z0-9._-]`, at most 64), is logged as `request_id` on every line of the request — `http.request`, `completion.usage`, `vision.describe`, errors. The gateway's own `req_id` goes back in the `X-Request-Id` response header (set after the handler, so streams carry it too). homestorm sends `homestorm-<uuid>` per seat turn and stores the returned ID. |

- **Checked:** 400 fast tests (6 new), lint clean. Deployed as `85f306c` (#53). Live, a homestorm DeepSeek Flash turn showed `$0.0017`, and its `completion.usage` line carried homestorm's `request_id`.

## Phase 15: Reachable Only From Arch (0.7.0)

The gateway has no login and spends real allowance, and nothing outside arch needs it: homecal, homenews and homestorm all call it inside the cluster. So it's being taken off the network.

- **Host check:** it answers only to `LLMGW_ALLOWED_HOSTS`; anything else gets a 403 `host_not_allowed`. This stops DNS rebinding, where a web page points its own domain at the gateway to look same-origin. `GET /` is exempt, because Kubernetes probes send the pod's IP as Host.
- **Web pages:** open CORS (`Access-Control-Allow-Origin: *`) is gone. Any page could call the gateway before. Now a request with an `Origin` other than the gateway's own address gets a 403 `origin_not_allowed`. Same-origin still works, so the Swagger UI's "Try it out" does too. Programs send no `Origin`, so apps aren't affected.
- **The short name stops working:** `http://llmgw.llmgw` gets a 403. Every app moved to `http://llmgw.llmgw.svc.cluster.local` first.
- **Names:** the docs, the OpenAPI `servers` and the examples use the full name.
- **No Ingress:** other devices can't reach it. Service IP pinned at `10.43.151.52`, and `/etc/hosts` on arch points the full name there, so `http://llmgw.llmgw.svc.cluster.local/docs` works in a browser on arch. `llmgw.arch.internal` is refused. Reasons and alternatives: [mcpgw's ADR 0008](https://github.com/autumnfallenwang/mcpgw/blob/main/docs/adr/0008-only-arch-and-the-cluster-no-auth.md).
- **Checked:** 394 fast tests. Full suite: everything passes except the 8 Anthropic e2e cases, which need a Claude login the dev run deliberately doesn't have.

## Phase 14: Consumer Feedback — Images, Streaming Usage, DeepSeek Effort (0.6.0)

From homestorm, an app on the gateway (2026-11-04). Each item checked against the code and live first; one claim was wrong (Claude Haiku wasn't describing DeepSeek's images: the general chain's local `qwen3-vl:8b` was).

| # | Task | Status | Notes |
|---|------|--------|-------|
| 79 | One description per image, in place | ✅ Done | `src/services/image/fallback.ts`: one vision call per image (the message's text for focus, "image N of M"), the description where the image was (`[Image N description: …]`), parts joined with a blank line (was `""`, also in `extractTextContent`). Up to 3 calls at once; a repeated image is described once. |
| 80 | Description cache | ✅ Done | `image_descriptions` in `state.db`, keyed by image bytes + describer + message text (+ detail, place, prompt version), 30 days (`VISION_FALLBACK_CACHE_DAYS`). Turn 2 onwards re-reads the stored text: live, the same two-image message took 1.2 s instead of 2.2 s, with no describe call. Failed descriptions aren't stored. |
| 81 | DeepSeek family describer | ✅ Done | `VISION_FALLBACK_DEEPSEEK=deepseek-flash`: `deepseek-v4-pro`'s images stay on the DeepSeek balance instead of loading qwen3-vl on the GPU. One `vision.describe` log line per request says who described what. |
| 82 | `/v1/models` `input` | ✅ Done | `["text"]` or `["text", "image"]`, from the catalog (Ollama: `/api/show` "vision"). |
| 83 | Streaming usage + V4 Pro `low` | ✅ Done | `stream_options.include_usage` (OpenAI's shape: a last chunk with no choices and the usage, `usage: null` on the others). pi-ai lists only high/max for `deepseek-v4-pro`; DeepSeek takes low on both models, so `pi.ts` `THINKING_LEVELS` adds it — `low` used to go out as `high`. 13 new tests; 369 fast pass, `test:deepseek-poc` 17/17 live. Version 0.6.0. |

## Phase 13: Usage Limits — `GET /v1/limits`

Backlog #12; [usage-limits.md](usage-limits.md). How much of each paid family's allowance is left, per model, so a chatbot can show it before and after each message.

| # | Task | Status | Notes |
|---|------|--------|-------|
| 71 | Store + parsers | ✅ Done | `src/services/limits/`: one parser per source (Claude's usage endpoint and `anthropic-ratelimit-unified-*` headers; Codex's `wham/usage`, `codex.rate_limits` event and `x-codex-*` headers; DeepSeek's balance), into one shape. The store is fed for free by every Claude/Codex response (pi-ai's `onResponse` / `onProviderStreamEvent` hooks) and on demand by the endpoints, cached 60 s with one fetch in flight per family. |
| 72 | Per-model mapping | ✅ Done | Account-wide windows apply to every model of a family; a scoped one (Claude's Fable) to the models it names. The binding window is the most-used one that applies; a family as a whole is bound by its account-wide windows. |
| 73 | `GET /v1/limits[?model=]` | ✅ Done | Same model resolution as chat (bare or `owned_by/model`; 400 ambiguous, 404 unknown). `available` is the one line to show: `percent` (with `binding` and `resets_at`), `balance`, `unlimited` (Ollama) or `unknown`. `status` ok / warning (80%, $1, or the provider's own) / exhausted / unknown (no data, or stale after 10 min of failing fetches). |
| 74 | Logging | ✅ Done | `completion.usage` per completion: tokens, `cost_usd`, the binding window or balance from the cache. |
| 76 | Tests | ✅ Done | 30 new unit tests (parsers on the POC fixtures, merging, caching, single-flight, failure and staleness, per-model mapping, the route, the hooks); 348 fast pass. `npm run test:limits-poc` 5/5 live. |
| 77 | Follow-ups (0.5.0) | ✅ Done | A model that failed its last check (`/v1/models` `status: "error"`, e.g. `gpt-6-sol` on Go) is `unavailable` with the reason instead of `ok`. Claude's older `five_hour`/`seven_day` objects fill in a window `limits[]` lacks (this account really has no 5-hour window: checked live). Every line logged during a request carries its `req_id` (AsyncLocalStorage + pino `mixin`), and `completion.usage`/`limits.*` name the provider by `owned_by`. Version 0.5.0, and `GET /` reports the image's `commit`. 8 new tests; 356 fast pass, `test:limits-poc` 5/5 live. |

## Phase 12: Model IDs — `provider/model`

Backlog #11; [model-ids.md](model-ids.md). Bare IDs resolved first-match across providers, so a collision would have silently shadowed a model. Done before the usage-limits work, which keys data by model.

| # | Task | Status | Notes |
|---|------|--------|-------|
| 66 | Plan docs | ✅ Done | [model-ids.md](model-ids.md), and [usage-limits.md](usage-limits.md) for Phase 13 (the POC findings per paid family, the shared response format, the store design). |
| 67 | Registry | ✅ Done | One entry list; each model gets a listed ID — bare when unique, `owned_by/model` when not. `lookupModel` returns found / ambiguous / missing; `resolveModel` stays for callers that only need found-or-not. A slash is a prefix only for our providers' own models, so Ollama community names (`user/model:tag`) stay whole. Collisions log `registry.ambiguous_models`. |
| 68 | Routes | ✅ Done | Chat and embeddings answer 400 `ambiguous_model` (naming the choices) instead of a silent pick. Credential re-resolves and the vision fallback go by the listed ID. Validation rows and `/v1/models` status are keyed by the listed ID, so colliding models get separate rows. |
| 69 | Tests | ✅ Done | 8 new: qualified IDs for all four providers, a real collision through the mock Ollama server, community names, unknown prefixes, the route 400. 317 fast pass. |

## Phase 11: DeepSeek Provider

Backlog #9; facts and decisions in [deepseek-provider.md](deepseek-provider.md). DeepSeek's API models behind the same OpenAI-compatible API, through pi-ai's `deepseek` provider (its `openai-completions` backend). The first metered backend: a static key, prepaid.

| # | Task | Status | Notes |
|---|------|--------|-------|
| 58 | Plan + decisions | ✅ Done | pi-ai rather than a passthrough; the key in one host file; open on the LAN with the prepaid balance as the cap; thinking off by default; both models; images on `deepseek-v4-pro` via the local fallback; no embeddings; opt-in live tests. |
| 59 | Host key file | ✅ Done | `~/.deepseek/api_key` (dir 700, file 600) from the key that lived only in `~/.zshrc` (mode 644). `~/.zshrc` now exports `DEEPSEEK_API_KEY` from the file, so ccsw works unchanged and the dotfile holds no key. |
| 60 | Shared host-file credential | ✅ Done | The Codex loader became `HostFileCredential` in `src/services/auth.ts`, used for both the Codex login and the DeepSeek key: read at load, re-read when the mtime changes (`ensureHostCredentialsFresh`, per request, before validation, before the validate route reloads the registry). `DEEPSEEK_CREDENTIALS_PATH`; no file, no models. |
| 61 | Registry + reasoning | ✅ Done | `deepseek-flash` (text + image) and `deepseek-v4-pro` (text), `owned_by: "deepseek"`, 1M context / 384K output from pi-ai's catalog, which matches DeepSeek's live `/models`. `reasoning_effort` maps to pi-ai's level (`thinking: enabled`); `deepseek-v4-pro` has only high/max. |
| 62 | Errors + tool_choice | ✅ Done | 402 "Insufficient Balance" → 429 `insufficient_quota`. DeepSeek forces a tool (`required`; a named tool offered alone) but its thinking mode rejects that (400, live), so a forced `tool_choice` turns thinking off. |
| 63 | Chart | ✅ Done | `hostMounts.deepseek` (`~/.deepseek` → `/home/node/host-deepseek`, read-only, `Directory`) + `DEEPSEEK_CREDENTIALS_PATH`. |
| 64 | Tests | ✅ Done | 14 new unit tests (307 fast pass). `npm run test:deepseek-poc` 14/14 live: both models, streaming, temperature, reasoning levels and `delta.reasoning`, tool round trips with thinking off and on (client drops the reasoning), forced `tool_choice` while asked to think, image on flash, image to v4-pro through the `qwen3-vl` fallback, 501 for embeddings, validation. |
| 65 | Deploy + verify on the cluster | ✅ Done | PR #41. The pod read the key from the mounted `~/.deepseek`, registered both models and boot-validated them `ok`. Live against `llmgw.arch.internal`: temperature, tool round trip, forced `tool_choice`, `reasoning_effort` none/high on both models; images on flash directly and on v4-pro through the fallback; embeddings 501. **Bug found doing it:** a DeepSeek 400 came back as 429 — `RATE_LIMIT_PATTERN` matched a bare `429` inside the request id (`…-4290-…`), which Anthropic's request ids can hit too. Now `429` counts only as the status prefix (`^429\b`), like the 400 and 402 patterns. 309 fast pass. |

## Phase 10: Model Coverage Audit — GPT via ChatGPT Go, Claude upkeep

Backlog #8. GPT worked on a ChatGPT Go login but production served none (`CODEX_ENABLED=false`); a live audit of Claude found it healthy apart from a coming retirement and a few API gaps. Full findings in [backlog.md](backlog.md) #8.

| # | Task | Status | Notes |
|---|------|--------|-------|
| 52 | Live POC: ChatGPT Go through pi-ai and the gateway | ✅ Done | `tests/codex-go.poc.test.ts`, opt-in (`npm run test:codex-poc`, ~40 real requests). Go answers `gpt-6-luna`, `gpt-5.6-terra`, `gpt-5.6-luna` — exactly the visible models the Codex backend's `GET /backend-api/codex/models` lists for the account; the other catalog models answer "not supported when using Codex with a ChatGPT account". 20/20 after the fixes. |
| 53 | Serve GPT on the cluster | ✅ Done (deploys on merge) | `deploy/chart/values.yaml` `CODEX_ENABLED: "true"` (the host `~/.codex` mount was already wired). `ensureCodexFresh()` re-reads `auth.json` when its mtime changes — per Codex request, before validation, and before the validate route reloads the registry — since the host's VS Code ChatGPT extension refreshes it (tokens last 10 days). |
| 54 | Codex API fixes | ✅ Done | The backend rejects `temperature` and pi-ai sends it anyway, so every client sending it got a 500: Codex models are flagged `supportsTemperature: false` and `stream()` drops it. `tool_choice` is now forwarded (`required`; a named tool is offered alone with `required`). A model the plan lacks is 404 `model_not_found` (`param: "model"`, via a new `BackendError.param`) instead of 500. `max_tokens` is documented as ignored. |
| 55 | `reasoning_effort` | ✅ Done | Request field (`none`…`max`) mapped by `reasoningOptions()` in `src/lib/pi.ts`: clamped with pi-ai's `clampThinkingLevel`, then Codex `reasoningEffort`, Claude adaptive `effort`, or a thinking budget inside `max_tokens` on Claude 4.5 and older (`adjustMaxTokensForThinking`). Absent, each model keeps its default. The vision fallback asks its model for `none`. |
| 56 | Claude upkeep | ✅ Done | Refusals (`rawStopReason: "refusal"`) answer 200 `finish_reason: "content_filter"` + `message.refusal` (streaming: a final `delta.refusal` chunk) instead of 500. `claude-sonnet-4-5` (+ `-20250929`) drop out of the registry from their 2026-11-30 retirement (`RETIRES`). Validation keeps the backend's error message. Live sweep before the changes: 14 Claude models × temperature / tool round trip / forced `tool_choice` = 42/42. |
| 57 | Upkeep: pi-ai 1.4.0, Dependabot, stale IDs | ✅ Done | pi-ai 1.4.0 (drops retired `gpt-5.3-codex-spark` and `gpt-5.5`; identical Anthropic catalog; same imports). `.github/dependabot.yml` matched the old `@mariozechner/pi-ai` name and was at its 5-open-PR limit — now `@earendil-works/pi-ai`, limit 10. Vision fallback defaults `claude-haiku-5-5` / `gpt-6-luna` (`gpt-4o-mini` was never a gateway model); `gpt-5.1` replaced in e2e and the OpenAPI examples. 293 fast tests pass; full `npm test` passes except the Anthropic e2e cases, which need a Claude login the dev run deliberately lacks. |

**Watch**: once pi-ai's bundled `@anthropic-ai/sdk` reaches 1.x (now 0.129.0), requests move to API version `2026-10-21`, which rejects `temperature`/`top_p`/`top_k` on every Claude model.

## Phase 9: Claude 5 Models + Tool Calling

Two gaps blocked agent use (an app that hands the model tools, runs them, and sends the results back): the Claude 5 models were missing, and tool calling was silently dropped. `tools` wasn't in the request schema, so Zod stripped it, and `tool` / assistant `tool_calls` messages failed with 400. The response side already mapped pi-ai tool calls.

| # | Task | Status | Notes |
|---|------|--------|-------|
| 47 | pi-ai 0.73 → `@earendil-works/pi-ai` 1.3 | ✅ Done | The package was renamed; `@mariozechner/pi-ai` stopped at 0.73.1 (2026-05), which is why `/v1/models` topped out at `claude-opus-4-7`. 1.x replaced the global registry with provider collections and made its OAuth helpers private, so **`src/lib/pi.ts` is now the only file that imports pi-ai**: per-API `stream()` dispatch on `model.api` (anthropic-messages, openai-completions, openai-codex-responses) with an explicit `apiKey`, `complete()` = `stream().result()`, the static catalog via `getBuiltinModels`, and the Anthropic refresh via `anthropicProvider().auth.oauth.refresh`. The gateway keeps its own credential chain (Phase 6); pi-ai's credential store isn't used. The Anthropic catalog is now the 4.5+ line plus **`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-1`** (and `-5` variants). The 3.x/4.0/4.1 IDs are gone (they were failing validation anyway). pi-ai drops `temperature` for models that refuse it (Opus 5.5). |
| 48 | OpenAI tool calling | ✅ Done | Request: `tools` (function tools; names `^[a-zA-Z0-9_-]{1,64}$`), `tool_choice` (`auto`/`none`/`required`/`{type:"function",function:{name}}`, mapped to Anthropic's `auto`/`none`/`any`/`{type:"tool",name}`, passed through to OpenAI-compatible backends, ignored without tools), `parallel_tool_calls` (accepted, ignored), assistant messages with `tool_calls` and null/absent `content`, `tool` messages (`tool_call_id`, string or text parts), and `developer` as an alias of `system`. A tool message must answer an earlier call (400 `invalid_tool_call_id`); arguments must be a JSON object (400 `invalid_tool_arguments`). Responses and SSE already carried `tool_calls`/`finish_reason: "tool_calls"`. **18 new tests** (`tests/tool-calling.test.ts`); 242 fast tests pass. Live, through a local instance: `qwen3:30b` did a full round trip (call → result → answer) and streamed a tool call. Full `npm test` with no Claude/Codex credentials: 330 pass, and the 12 failures are the live Claude/Codex e2e cases. |
| 49 | Live check on k3s + forced `tool_choice` on Claude 5 | ✅ Done | After #25 deployed: `/v1/models` lists the 5.x IDs, and the call → result → answer round trip passed on `claude-sonnet-5-5`, `claude-opus-5-5`, `claude-haiku-5-5` and `claude-haiku-4-5`, plus a streamed tool call on Sonnet 5.5. `tool_choice: "required"` returned 500: pi-ai turns adaptive thinking on by default for the Claude 5 models (`compat.supportsMidConvoEffort`), and Anthropic allows only `auto`/`none` while a model thinks. Now a forced choice (`required` or a named function) sends `thinkingEnabled: false`, and on models that can't stop thinking (`thinkingLevelMap.off: null`: Sonnet 5.5, Opus 5.5, Fable 5, Fable 5.1) it's a 400 `unsupported_tool_choice` before any upstream call. Separately, an upstream 400 (`400 {...invalid_request_error...}`) now maps to 400 `invalid_input` instead of 500. 247 fast tests pass. |
| 50 | Compatibility pass for the home apps | ✅ Done | The callers are homejobboard and homenews (system + user message, `temperature: 0.2`, no `max_tokens`). The request schema only grew. Upstream requests from the old (pi-ai 0.73) and new code were captured against a local fake server and diffed: Ollama is byte-identical; for Claude, pi-ai 1.x sent the model's whole `max_tokens` (64k/128k) where 0.73 sent a third, so `src/lib/pi.ts` now defaults Anthropic `max_tokens` to `floor(model.maxTokens / 3)` as 0.73 did, and the bodies for haiku-4-5, sonnet-4-5, opus-4-5 and opus-4-6 are identical to before (`claude-sonnet-4-6` gets 42,666, as pi-ai now gives it a 128k maximum). A live pass over every Claude model found `claude-sonnet-5` and `claude-fable-5` reject a non-default temperature ("`temperature` is deprecated for this model"), which pi-ai's catalog doesn't flag; `getModels` now marks them `supportsTemperature: false`. 252 fast tests pass. |
| 51 | New models validated at boot; forced tools on always-thinking Claude; backend errors logged | ✅ Done | **Validation:** `/v1/models` showed `status: "unknown"` for every model added since the last `POST /v1/models/validate` (the June batch predated the 5.x IDs). At startup the gateway now validates, in the background, only the registered models with no stored result and merges them into the report (`AppDb.mergeValidationResults`), so checked models and Ollama's GPU are left alone; merged rows report their own `validated_at`. `VALIDATE_NEW_MODELS_ON_BOOT=false` turns it off. Full runs now stamp rows with the batch time. The 32-token probe was checked live on the thinking models (each answered in 4 tokens). **tool_choice per backend** (each case measured live): a forced single tool (a named function, or `required` with one tool) is now offered on its own. For Anthropic that goes with `any` (thinking off where the model allows): a named Anthropic `tool_choice` alone was ignored by Opus 5 and Haiku 5.5, which picked another tool. Where the choice can't be sent (Sonnet 5.5, Opus 5.5 and Fable 5/5.1 always think; Ollama ignores `tool_choice`), the system prompt asks for the tool: 24/24 on those Claude models, 6/6 on gemma4 and qwen3. `required` over several tools is `any` for Anthropic and a 400 `unsupported_tool_choice` where it can't be sent (asking in words got 14/24 and 3/6). `none` withholds the tools from Ollama, which called them anyway. A named tool missing from `tools` is a 400 `invalid_tool_choice`. Codex is left as it was. **Logging:** a failed backend call logs `completion.backend_error` (provider, model, `err_message`); before, Loki had the 500 status but not why. 264 fast tests pass; boot validation checked locally against a stand-in Ollama; upstream bodies for each tool_choice case captured offline. v0.4.1. |

**Local testing and the Claude login.** `tests/e2e.test.ts` and `tests/compatibility.test.ts` call `loadCredentials()` with the defaults, so on a machine whose `~/.llm-gateway` DB has no chain they **seed from `~/.claude/.credentials.json` and refresh it**. Anthropic refresh tokens are single-use, so that rotates the host's own Claude login out from under it. Run them with `ANTHROPIC_SEED_PATH=/nonexistent npm test` unless you mean to mint a new chain.

## Phase 8: k3s Migration

Migrate llmgw off Docker Compose / `network_mode: host` and onto the home k3s cluster (`aaron-desktop-arch`, `192.168.1.163`). Adopts the same GitOps shape (Pattern C) as the rest of the home stack: code + Helm chart in this repo's `deploy/chart/`, ArgoCD `Application` CR in `arch-infra`, GHA pushes images to GHCR and bumps the SHA in arch-infra.

**Architecture**: namespace `llmgw` with Deployment (1 replica, non-root UID 1000), Service `port: 80 → targetPort: 51277`, Ingress `llmgw.arch.local` via Traefik, 1Gi `local-path` PVC at `/home/node/.llm-gateway` for SQLite state, hostPath RO directory mounts for `~/.claude` + `~/.codex` credential seeds. Ollama stays on host (no GPU passthrough yet) — rebound to `0.0.0.0:11434` and reached from the pod via a `Service ollama` + manual `Endpoints` → `192.168.1.163:11434`. Pod talks to `http://ollama.llmgw:11434`.

Source of truth for the migration lives in `docs/k3s-migration/`:
- [k3s-migration/01-PLAN.md](k3s-migration/01-PLAN.md) — detailed phase-by-phase plan with manifests
- [k3s-migration/02-K3S_REFERENCE.md](k3s-migration/02-K3S_REFERENCE.md) — cluster context: what's deployed, conventions, common ops
- [k3s-migration/03-SESSION_MEMO.md](k3s-migration/03-SESSION_MEMO.md) — locked decisions (storage, networking, CI/CD shape)

**Key locked decisions** (from session memo):
- **Storage**: PVC + SQLite (`better-sqlite3`) replaces JSON files for credential cache + validation report. First-boot migration imports the legacy JSON files if present, then ignores them.
- **CI**: GHA on PR runs `test:fast` only (no live Ollama in CI). Full `npm test` stays the pre-merge local gate. Main branch builds + pushes to GHCR + commits SHA bump to `arch-infra` via fine-grained PAT (`ARCH_INFRA_TOKEN`).
- **CD**: ArgoCD pulls arch-infra every ~3 min. No webhook (NAT-friendly).
- **Ollama**: rebound early (before app changes ship) so dev iteration uses the same network path as production.

| # | Task | Status | Notes |
|---|------|--------|-------|
| 40 | SQLite storage layer | ✅ Done | `better-sqlite3@12.9.0` + `src/lib/db.ts` exposes `openDb/getDb/setDb` and typed `readCredentialChain/writeCredentialChain/readValidationReport/writeValidationReport`. Schema: `credentials_chain` (provider PK), `model_validation` (model PK), `meta` (validation batch ISO). WAL journal. `src/services/auth.ts` reads/writes Anthropic chain via DB; `src/services/validation.ts` writes the report in a transaction. `src/index.ts` opens the DB + runs `importLegacyJson()` once at startup (idempotent — skips when rows already exist) so existing pods carry forward `anthropic-credentials.json` + `models.json` into the new schema. `LLMGW_DB_PATH` env var added (default `~/.llm-gateway/state.db`). e2e + compatibility test files initialize an in-memory DB in `beforeAll`. **15 new DB tests + 3 new validation tests; 228 unit tests pass total** (`test:fast`). E2e suite green for Ollama-backed tests; 6 codex/gemini failures observed are pre-existing upstream-auth issues unrelated to this task. |
| 41 | Dockerfile hardening | ✅ Done | `deploy/Dockerfile`: transient `apk add --virtual .build python3 make g++` for `better-sqlite3` native compile, paired with `apk del .build` after `npm ci` in the same layer; `USER node` (UID 1000) before `CMD`. Verified: image builds clean; `docker run --rm llmgw:hardened id` → `uid=1000(node) gid=1000(node)`; in-container `require('better-sqlite3')` round-trips a `:memory:` insert/select under UID 1000. Image size 789MB (+~330MB vs pre-SQLite) is `better-sqlite3` build intermediates — multi-stage build is a follow-up, out of scope for task 41. |
| 42 | Helm chart at `deploy/chart/` | ✅ Done | `deploy/chart/{Chart.yaml,values.yaml,.helmignore}` + 7 templates: `_helpers.tpl`, `deployment.yaml` (single-replica + `Recreate` strategy so two pods never race on the SQLite WAL), `service.yaml` (port 80 → targetPort 51277), `ingress.yaml` (Traefik, `llmgw.arch.local`), `pvc.yaml` (1Gi `local-path`), `ollama-service.yaml` (Service + manual `v1/Endpoints` → `192.168.1.163:11434`), `NOTES.txt`. hostMounts RO Directory for `~/.claude` + `~/.codex`; `gemini` mount gated on `hostMounts.gemini.enabled` (off by default). securityContext split into pod-level (`runAsNonRoot/runAsUser/runAsGroup/fsGroup`) and container-level (`allowPrivilegeEscalation: false`, `capabilities: drop ALL`) — `allowPrivilegeEscalation` would be silently dropped at pod level otherwise. Verification: `helm lint deploy/chart/` clean; `helm template` renders 6 resources; `kubectl apply --dry-run=client` validates them all (only warning: v1/Endpoints deprecated in v1.33+, flagged as a follow-up to migrate to EndpointSlice). |
| 43 | GHA + GHCR + arch-infra bump | ✅ Done (workflow shipped; Phase 0 manual steps pending) | `.github/workflows/build.yml`: `test` job (`npm ci` + `npm run lint` + `npm run test:fast`) on PR + main + `workflow_dispatch`; `build-and-deploy` job on main pushes `ghcr.io/autumnfallenwang/llm-gateway:{latest,<sha>}` via BuildKit + GHA layer cache, then clones `arch-infra` and uses `yq -i` to rewrite `apps/llmgw.yaml`'s `image.tag` parameter to `${{ github.sha }}` (more robust than the plan's greedy `sed`). Defensive guards: warn-skip when `ARCH_INFRA_TOKEN` is unset and when `apps/llmgw.yaml` is absent (lets the workflow land before Phase 0 setup and task 45's Application CR). Concurrency group `build-${{ github.ref }}` with `cancel-in-progress: false` serializes back-to-back main pushes so a slow bump never gets killed mid-`git push`. Workflow YAML parses clean; `yq` targeting logic verified locally (Python sim — `image.tag` mutates, siblings untouched). **Still pending (manual UI, owner-only)**: 0.1 create PAT `ARCH_INFRA_TOKEN` (Contents: write on `arch-infra` only); 0.2 add as repo secret in `llm-gateway`; 0.3 after first build, flip GHCR package to public + link to repo with Write role. |
| 44 | Ollama rebind to 0.0.0.0 | ✅ Done | Shipped `deploy/host/ollama-override.conf` (systemd drop-in `Environment="OLLAMA_HOST=0.0.0.0:11434"`) + `deploy/host/README.md` runbook (install / verify / rollback / security note). Owner installed via `sudo install -d … && sudo install -m 644 … && sudo systemctl daemon-reload && sudo systemctl restart ollama`. Verified: `ss -tlnp \| grep 11434` → `*:11434`; in-cluster `kubectl run --rm test-ollama --image=alpine -- wget -qO- http://192.168.1.163:11434/api/tags` returns Ollama's models JSON; compose container's `/v1/models` still returns all 38 models (loopback still works). |
| 45 | arch-infra registration | ✅ Done | `arch-infra/apps/llmgw.yaml` committed + pushed. ArgoCD synced + healthy; pod `1/1 Running`; `http://llmgw.arch.local/` returns 200; `/v1/models` returns 38 models matching the compose container (9 Ollama / 22 Anthropic / 7 Codex). End-to-end smoke test (Ollama chat completion via Ingress) returned a real response. **Three follow-ups required during sync** (worth knowing if other apps land here later): (1) GHA's `gh repo clone` doesn't bake the PAT into the push URL — switched to `git clone https://x-access-token:${GH_TOKEN}@github.com/...`. (2) The cluster's ArgoCD `argocd-cm` excludes both `v1/Endpoints` and `discovery.k8s.io/EndpointSlice` from sync (UI-clutter reduction default), so the manual Service+Endpoints redirection for Ollama silently dropped — replaced with direct `OLLAMA_BASE_URL: http://192.168.1.163:11434`. (3) `deploy/chart/templates/ollama-service.yaml` removed; `ollama.{hostIp,port}` values entries removed; chart now renders 4 resources (was 6). |
| 46 | Cutover + retire compose | ✅ Done (compose container down; deploy/compose.yaml + deploy/llmgw retained for now) | `/etc/hosts` entry added; compose container `docker compose down` clean; host port 51277 verified free. Full smoke test passed against `http://llmgw.arch.local/`: health, `/v1/models` (38 = 9 Ollama + 22 Anthropic + 7 Codex), Ollama+Anthropic chat (sync + streaming), embeddings (single + batch), vision direct (qwen3-vl:8b → "red") and vision fallback (qwen3:30b via fallback chain → "red"), unknown-model 404, `/docs`. `/v1/models/validate` returned 24 ok / 14 error (Codex+Gemini are upstream-dead from lost subscriptions, expected). SQLite + WAL files confirmed on the PVC at `/home/node/.llm-gateway/`. Pod restart preserves the validation report and the Anthropic OAuth chain (`auth.credentials.loaded source: "db"`, no refresh fired). `deploy/compose.yaml` + `deploy/llmgw` left in tree pending a stability bake; remove in a follow-up commit. |

**Risks / open questions**:
- **CI test scope**: GHA can't reach a live Ollama, so the build job uses `test:fast` only. The full e2e suite remains a local pre-merge gate (run via `/check` or `npm test`). If an Ollama-touching regression slips through, ArgoCD's selfHeal will still roll the broken image — the validation hit comes from `/v1/models/validate` post-cutover, not from CI. Worth re-evaluating later if we want a live-Ollama test job (self-hosted runner on the Arch box, or a lightweight Ollama sidecar in CI).
- **First-boot data migration**: legacy JSON files (`anthropic-credentials.json`, `models.json`) exist on the host's `~/.llm-gateway` volume; the new pod will mount the same path via PVC. If we keep using the same host directory for the PVC source (or pre-seed the PVC), task 40's first-boot import path runs cleanly. Otherwise we cold-start the validation cache (recoverable but noisy on the first request).
- **Anthropic OAuth chain transfer**: the cache file (`anthropic-credentials.json`) holds a live refresh token. Carrying it forward via the migration import means the new container resumes the existing chain instead of forcing a re-seed from `~/.claude/.credentials.json`. This avoids racing the host `claude` CLI for a fresh token at cutover.

**Out of scope** (deferred):
- Run Ollama in k3s — needs GPU passthrough, separate effort.
- Sealed Secrets — llmgw has no DB password / API key; install when homecal/homenews land.
- Codex / Gemini lazy refresh — same shape as the Anthropic fix from Phase 6, but neither is currently breaking.

## Previous Milestones

Phase 1 backend + streaming + Docker deploy complete. See tasks 1–10 above.
Phase 2 image processing pipeline complete. See tasks 11–20 above.
Phase 3 context window management complete. See tasks 21–23 above.
Phase 4 provider expansion & tooling complete. See tasks 24–27 above.
Phase 5 embeddings support complete. See tasks 28–32 above. New `POST /v1/embeddings` route, per-capability validator dispatch, `embedding_dimensions` on `/v1/models`. Spec doc + POC at `docs/openai-embeddings-spec.md`.
Phase 6 Anthropic auth hotfix complete. See tasks 33–37 above. Container-private credential chain via seed/cache split, lazy refresh + single-flight mutex on the request path.
Phase 7 structured logging complete. See tasks 38–39e above. pino JSON-per-line + per-request access log middleware + Docker log size cap.
Phase 13 usage limits complete. See tasks 71–76 above. `GET /v1/limits`, `completion.usage` logging.
Phase 12 model IDs complete. See tasks 66–69 above. `provider/model` IDs, `ambiguous_model`.
Phase 11 DeepSeek provider complete. See tasks 58–64 above. pi-ai's `deepseek` provider, key in `~/.deepseek/api_key`.
Phase 10 model coverage audit complete. See tasks 52–57 above. GPT via ChatGPT Go, `reasoning_effort`, Claude refusals and retirements, pi-ai 1.4.0.
