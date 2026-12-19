/**
 * Live check: Gemini's API models through the gateway, with the key from the host file
 * (`GEMINI_CREDENTIALS_PATH`, default ~/.gemini-api/api_key). See docs/gemini-provider.md.
 *
 * Opt-in. It makes ~45 real requests and spends Gemini money (about ten cents):
 *
 *   npm run test:gemini-poc
 *
 * Anthropic, Codex and DeepSeek point at nothing. The balance it counts down is its own, in an
 * in-memory database: the deployed gateway's estimate doesn't see this spend.
 */
import { readFileSync } from "node:fs";
import { type ServerType, serve } from "@hono/node-server";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const RUN = process.env.GEMINI_POC === "1";
const GOOGLE = "https://generativelanguage.googleapis.com";
const FLASH = "gemini-3.8-flash";
const HYDROGEN = "gemini-4-hydrogen";
const PRO = "gemini-3.1-pro-preview";

const WEATHER = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Get the current weather for a city.",
    parameters: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
};
const TIME = {
  type: "function",
  function: { ...WEATHER.function, name: "get_time", description: "Get the time in a city." },
};

/** The suite's findings (which models, what they cost) are its point, so print them. */
function report(data: unknown) {
  // biome-ignore lint/suspicious/noConsole: the POC's output is a report for a human
  typeof data === "string" ? console.info(data) : console.table(data);
}

describe.skipIf(!RUN)("Gemini API through the gateway", () => {
  let server: ServerType;
  let baseUrl: string;
  let apiKey: string;
  let catalogIds: string[];

  beforeAll(async () => {
    // src/config.ts reads these at import time, so set them before any gateway import.
    process.env.ANTHROPIC_SEED_PATH = "/nonexistent";
    process.env.CODEX_ENABLED = "false";
    process.env.DEEPSEEK_CREDENTIALS_PATH = "/nonexistent";

    const { GEMINI_CREDENTIALS_PATH } = await import("../src/config.js");
    apiKey = readFileSync(GEMINI_CREDENTIALS_PATH, "utf-8").trim();
    const { getModels } = await import("../src/lib/pi.js");
    catalogIds = getModels("google").map((m) => m.id);

    const { openDb, setDb } = await import("../src/lib/db.js");
    const { loadCredentials } = await import("../src/services/auth.js");
    const registry = await import("../src/services/registry.js");
    const { default: app } = await import("../src/app.js");

    setDb(openDb(":memory:"));
    await loadCredentials();
    await registry.loadRegistry();
    server = serve({ fetch: app.fetch, port: 0 });
    const addr = server.address();
    baseUrl = `http://localhost:${typeof addr === "object" && addr ? addr.port : 0}`;
    const set = await send("PUT", "/v1/limits/google/balance", { prepaid: 5, credits: 10 });
    expect(set.status).toBe(200);
  }, 30_000);

  afterAll(async () => {
    if (!server) return;
    const { details } = await limits();
    report(`this run cost about $${details.spent_since}`);
    server.close();
  });

  function send(method: string, path: string, body: Record<string, unknown>) {
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  const post = (path: string, body: Record<string, unknown>) => send("POST", path, body);
  const limits = async () => (await fetch(`${baseUrl}/v1/limits?model=${FLASH}`)).json();

  // max_tokens bounds what one runaway answer can cost: it happened once, at about $0.80.
  async function chat(body: Record<string, unknown>) {
    const res = await post("/v1/chat/completions", { model: FLASH, max_tokens: 4000, ...body });
    const json = await res.json();
    expect(res.status, JSON.stringify(json)).toBe(200);
    return json;
  }

  /** A streamed completion's chunks, after checking it ended with [DONE]. */
  async function chunks(body: Record<string, unknown>) {
    const res = await post("/v1/chat/completions", {
      model: FLASH,
      max_tokens: 4000,
      ...body,
      stream: true,
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const data = (await res.text())
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => l.slice(6));
    expect(data[data.length - 1], data.join("\n")).toBe("[DONE]");
    return data.slice(0, -1).map((d) => JSON.parse(d));
  }

  const pong = [{ role: "user", content: "Reply with exactly: pong" }];
  const math = [{ role: "user", content: "What is 17 * 23? Reply with just the number." }];

  // ── The key and the catalog ─────────────────────────────────────────────

  it("the key works, and Google lists every model the gateway registers", async () => {
    const res = await fetch(`${GOOGLE}/v1beta/models?pageSize=1000`, {
      headers: { "x-goog-api-key": apiKey },
    });
    expect(res.status).toBe(200);
    const live = ((await res.json()).models as { name: string }[]).map((m) => m.name.slice(7));
    const unregistered = live.filter((id) => /^gemini-\d/.test(id) && !catalogIds.includes(id));
    report(`registered: ${catalogIds.join(", ")}`);
    report(`Google also lists: ${unregistered.join(", ")}`);
    expect(live).toEqual(expect.arrayContaining(catalogIds));
  });

  // Also what POST /v1/models/validate does, so it shows which models this account can use.
  it("validates every registered model", { timeout: 300_000 }, async () => {
    const { validateSingleModel } = await import("../src/services/validation.js");
    const { resolveModel } = await import("../src/services/registry.js");
    const rows: { model: string; status: string; ms?: number; error?: string }[] = [];
    for (const id of catalogIds) {
      const resolved = resolveModel(id);
      if (!resolved) throw new Error(`${id} isn't registered`);
      const { status, latencyMs, error } = await validateSingleModel(resolved, 60_000);
      rows.push({ model: id, status, ms: latencyMs, error: error?.slice(0, 120) });
    }
    report(rows);
    expect(rows.filter((r) => r.status !== "ok")).toEqual([]);
  });

  // ── Chat ────────────────────────────────────────────────────────────────

  it("answers a chat completion with usage and cost", { timeout: 180_000 }, async () => {
    for (const model of [FLASH, HYDROGEN, PRO]) {
      const json = await chat({ model, messages: pong });
      expect(json.choices[0].message.content, model).toMatch(/pong/i);
      expect(json.choices[0].finish_reason).toBe("stop");
      expect(json.usage.cost_usd).toBeGreaterThan(0);
    }
  });

  it("streams, ending with the usage when asked", { timeout: 120_000 }, async () => {
    const all = await chunks({ messages: pong, stream_options: { include_usage: true } });
    expect(all.map((c) => c.choices[0]?.delta?.content ?? "").join("")).toMatch(/pong/i);
    const last = all[all.length - 1];
    report(last.usage);
    expect(last.choices).toEqual([]);
    expect(last.usage.total_tokens).toBeGreaterThan(0);
  });

  it("takes temperature and a system prompt", { timeout: 120_000 }, async () => {
    const json = await chat({
      temperature: 0.2,
      messages: [
        { role: "system", content: "Answer in French." },
        { role: "user", content: "Say good morning." },
      ],
    });
    expect(json.choices[0].message.content).toMatch(/bonjour/i);
  });

  // ── Reasoning ───────────────────────────────────────────────────────────

  it("takes every reasoning_effort", { timeout: 300_000 }, async () => {
    for (const effort of ["none", "medium", "max"]) {
      for (const model of [FLASH, HYDROGEN]) {
        const json = await chat({ model, messages: math, reasoning_effort: effort });
        expect(json.choices[0].message.content, `${model} ${effort}`).toMatch(/391/);
      }
    }
  });

  it("streams the reasoning as delta.reasoning", { timeout: 120_000 }, async () => {
    const puzzle =
      "A bat and a ball cost $1.10; the bat costs $1 more than the ball. The ball's price?";
    const all = await chunks({
      messages: [{ role: "user", content: puzzle }],
      reasoning_effort: "high",
    });
    const deltas = all.map((c) => c.choices[0]?.delta ?? {});
    expect(deltas.some((d) => typeof d.reasoning === "string" && d.reasoning.length > 0)).toBe(
      true,
    );
    expect(deltas.map((d) => d.content ?? "").join("")).toMatch(/0\.05|5 cents/);
  });

  // ── Tools ───────────────────────────────────────────────────────────────

  const question = {
    role: "user",
    content: "What's the weather in Paris right now? Use the tool.",
  };
  const result = (id: string) => ({ role: "tool", tool_call_id: id, content: '{"temp_c": 17}' });

  // An OpenAI client sends back role/content/tool_calls only, never Gemini's signature.
  it("round-trips a tool call", { timeout: 240_000 }, async () => {
    for (const model of [FLASH, HYDROGEN, PRO]) {
      const first = await chat({ model, messages: [question], tools: [WEATHER] });
      expect(first.choices[0].finish_reason, JSON.stringify(first)).toBe("tool_calls");
      const [call] = first.choices[0].message.tool_calls;
      report(`${model} tool call id: ${call.id}`);
      const second = await chat({
        model,
        tools: [WEATHER],
        messages: [question, first.choices[0].message, result(call.id)],
      });
      expect(second.choices[0].message.content, model).toMatch(/17/);
    }
  });

  it("round-trips streamed and parallel tool calls", { timeout: 120_000 }, async () => {
    const both = { role: "user", content: "Use the tools: weather in Paris, and weather in Rome." };
    const calls: { id: string; type: string; function: { name: string; arguments: string } }[] = [];
    for (const c of await chunks({ model: HYDROGEN, messages: [both], tools: [WEATHER] })) {
      for (const d of c.choices[0]?.delta?.tool_calls ?? []) {
        const known = calls[d.index];
        if (known) known.function.arguments += d.function.arguments;
        else calls[d.index] = { id: d.id, type: "function", function: { ...d.function } };
      }
    }
    report(`parallel calls: ${calls.map((c) => c.function.arguments).join(" ")}`);
    expect(calls.length).toBeGreaterThan(0);
    const json = await chat({
      model: HYDROGEN,
      tools: [WEATHER],
      messages: [
        both,
        { role: "assistant", content: null, tool_calls: calls },
        ...calls.map((c) => result(c.id)),
      ],
    });
    expect(json.choices[0].finish_reason).toMatch(/stop|tool_calls/);
  });

  // As after a restart, or when a conversation started on Claude or GPT.
  it("continues a tool call it has no signature for", { timeout: 120_000 }, async () => {
    for (const model of [FLASH, HYDROGEN, PRO]) {
      const calls = ["Paris", "Rome"].map((city, i) => ({
        id: `call_from_elsewhere_${i}`,
        type: "function",
        function: { name: "get_weather", arguments: JSON.stringify({ city }) },
      }));
      const json = await chat({
        model,
        tools: [WEATHER],
        messages: [
          { role: "user", content: "Weather in Paris and Rome?" },
          { role: "assistant", content: null, tool_calls: calls },
          ...calls.map((c) => result(c.id)),
        ],
      });
      expect(json.choices[0].message.content, model).toMatch(/17/);
    }
  });

  it("forces a tool with tool_choice", { timeout: 180_000 }, async () => {
    const sayHi = [{ role: "user", content: "Say hi." }];
    const required = await chat({
      messages: sayHi,
      tools: [WEATHER, TIME],
      tool_choice: "required",
      reasoning_effort: "high",
    });
    expect(required.choices[0].finish_reason).toBe("tool_calls");
    const named = await chat({
      messages: sayHi,
      tools: [WEATHER, TIME],
      tool_choice: { type: "function", function: { name: "get_time" } },
    });
    expect(named.choices[0].message.tool_calls[0].function.name).toBe("get_time");
    const none = await chat({ messages: [question], tools: [WEATHER], tool_choice: "none" });
    expect(none.choices[0].message.tool_calls).toBeUndefined();
  });

  // ── Images ──────────────────────────────────────────────────────────────

  it("reads an image", { timeout: 120_000 }, async () => {
    const red = { create: { width: 64, height: 64, channels: 3, background: "#ff0000" } } as const;
    const png = await sharp(red).png().toBuffer();
    const json = await chat({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "What color is this image? Answer with one word." },
            {
              type: "image_url",
              image_url: { url: `data:image/png;base64,${png.toString("base64")}` },
            },
          ],
        },
      ],
    });
    expect(json.choices[0].message.content).toMatch(/red/i);
  });

  // ── Edges ───────────────────────────────────────────────────────────────

  it("has no embeddings here: 501 provider_unsupported", async () => {
    const res = await post("/v1/embeddings", { model: FLASH, input: "hi" });
    expect(res.status).toBe(501);
    expect((await res.json()).error.code).toBe("provider_unsupported");
  });

  it("takes a request's cost off the estimated balance", { timeout: 120_000 }, async () => {
    const before = (await limits()).details.spent_since;
    const { usage } = await chat({ messages: pong });
    const after = await limits();
    expect(after).toMatchObject({
      source: "estimate",
      available: { kind: "balance", estimated: true },
    });
    expect(after.details.spent_since - before).toBeCloseTo(usage.cost_usd, 5);
  });

  it("counts an answer the app hung up on", { timeout: 120_000 }, async () => {
    const before = (await limits()).details.spent_since;
    const hangUp = new AbortController();
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: FLASH,
        stream: true,
        messages: [{ role: "user", content: "Write 150 words about rivers." }],
      }),
      signal: hangUp.signal,
    });
    await res.body?.getReader().read();
    hangUp.abort();
    await expect
      .poll(async () => (await limits()).details.spent_since, { timeout: 60_000, interval: 500 })
      .toBeGreaterThan(before);
  });
});
