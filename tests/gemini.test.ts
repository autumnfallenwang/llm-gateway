/** Gemini's corrections in src/lib/pi.ts, through pi-ai's real Google backend and a fake API. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackendError } from "../src/errors";
import { openDb, setDb } from "../src/lib/db";
import {
  type AssistantMessage,
  type Context,
  complete,
  errorText,
  getModels,
  observeCalls,
  reasoningOptions,
  stream,
} from "../src/lib/pi";
import { ChatCompletionRequestSchema } from "../src/schemas/chat";
import { createCompletion } from "../src/services/completion";
import type { ResolvedModel } from "../src/services/registry";
import { validateSingleModel } from "../src/services/validation";

interface Part {
  text?: string;
  functionCall?: { name: string; args: Record<string, unknown>; id?: string };
  thoughtSignature?: string;
}

const fetchMock = vi.fn<typeof fetch>();
/** Google sends base64; pi-ai drops anything else. */
const SIGNATURE = "abcdabcd";

function gemini(id: string) {
  const model = getModels("google").find((m) => m.id === id);
  if (!model) throw new Error(`${id} not in the catalog`);
  return model;
}

function answer(parts: Part[], usage: Record<string, number> = {}, finishReason = "STOP") {
  const body = {
    candidates: [{ content: { role: "model", parts }, finishReason }],
    usageMetadata: usage,
  };
  return new Response(`data: ${JSON.stringify(body)}\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

function failure(code: number, message: string) {
  return new Response(JSON.stringify({ error: { code, message, status: "X" } }), {
    status: code,
    headers: { "Content-Type": "application/json" },
  });
}

/** The `contents` of the n-th request sent. */
function sentContents(n: number): { role: string; parts: Part[] }[] {
  return JSON.parse(String(fetchMock.mock.calls[n]?.[1]?.body)).contents;
}

const hi: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
const opts = { apiKey: "AQ.test" };

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  setDb(openDb(":memory:"));
});

afterEach(() => {
  observeCalls(undefined);
  setDb(undefined);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("which Gemini models are registered", () => {
  it("is the numbered Gemini models this account can use under their own name", () => {
    const ids = getModels("google").map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining(["gemini-4-carbon", "gemini-3.8-flash"]));
    for (const id of ["gemini-2.5-pro", "gemini-4-argon", "gemini-3.5-flash", "gemini-3.7-flash"]) {
      expect(ids).not.toContain(id);
    }
    for (const id of ids) expect(id).toMatch(/^gemini-\d/);
    expect(ids.filter((id) => /latest|customtools/.test(id))).toEqual([]);
  });

  it("drops gemini-3.1-flash-lite from the day Google shuts it down", () => {
    const listed = () => getModels("google").some((m) => m.id === "gemini-3.1-flash-lite");
    vi.useFakeTimers({ now: new Date("2027-05-06T23:59:00Z"), toFake: ["Date"] });
    expect(listed()).toBe(true);
    vi.setSystemTime(new Date("2027-05-07T00:00:00Z"));
    expect(listed()).toBe(false);
  });
});

describe("default max_tokens on Gemini", () => {
  const limit = () =>
    JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).generationConfig.maxOutputTokens;

  it("is a third of the model's maximum, so a runaway answer has a price limit", async () => {
    fetchMock.mockResolvedValueOnce(answer([{ text: "ok" }]));
    await complete(gemini("gemini-3.1-pro-preview"), hi, opts);
    expect(limit()).toBe(21_845);
  });

  it("is the caller's when set", async () => {
    fetchMock.mockResolvedValueOnce(answer([{ text: "ok" }]));
    await complete(gemini("gemini-3.1-pro-preview"), hi, { ...opts, maxTokens: 60_000 });
    expect(limit()).toBe(60_000);
  });
});

describe("reasoning_effort on Gemini", () => {
  it("is a thinking level, moved to the nearest one the model has", () => {
    const carbon = gemini("gemini-4-carbon");
    expect(reasoningOptions(carbon, "high")).toEqual({
      thinking: { enabled: true, level: "HIGH" },
    });
    expect(reasoningOptions(carbon, "max")).toEqual({ thinking: { enabled: true, level: "HIGH" } });
    expect(reasoningOptions(carbon, "none")).toEqual({ thinking: { enabled: true, level: "LOW" } });
    expect(reasoningOptions(gemini("gemini-3.6-flash"), "none")).toEqual({
      thinking: { enabled: true, level: "MINIMAL" },
    });
  });
});

describe("thought signatures", () => {
  const call = { type: "toolCall" as const, name: "get_weather", arguments: { city: "Paris" } };
  function history(calls: { id: string; name?: string }[], modelId = "gemini-4-carbon"): Context {
    const stamp = { timestamp: 0 };
    return {
      messages: [
        { role: "user", content: "weather?", ...stamp },
        {
          role: "assistant",
          content: calls.map((c) => ({ ...call, ...c })),
          api: "google-generative-ai",
          provider: "google",
          model: modelId,
          usage: {} as AssistantMessage["usage"],
          stopReason: "toolUse",
          ...stamp,
        },
        ...calls.map((c) => ({
          role: "toolResult" as const,
          toolCallId: c.id,
          toolName: c.name ?? call.name,
          content: [{ type: "text" as const, text: "18C" }],
          isError: false,
          ...stamp,
        })),
      ],
    };
  }
  const signaturesSent = (n: number) =>
    sentContents(n)
      .flatMap((c) => c.parts)
      .filter((p) => p.functionCall)
      .map((p) => p.thoughtSignature);

  it("go back with the tool call an app returns without one", async () => {
    const model = gemini("gemini-4-carbon");
    fetchMock.mockResolvedValueOnce(
      answer([
        {
          functionCall: { name: "get_weather", args: { city: "Paris" }, id: "call-a" },
          thoughtSignature: SIGNATURE,
        },
      ]),
    );
    const first = await complete(model, hi, opts);
    expect(first.stopReason).toBe("toolUse");

    fetchMock.mockResolvedValueOnce(answer([{ text: "18C" }]));
    await complete(model, history([{ id: "call-a" }]), opts);
    expect(signaturesSent(1)).toEqual([SIGNATURE]);
  });

  it("are replaced by Google's skip marker when unknown, on a turn's first call only", async () => {
    fetchMock.mockResolvedValueOnce(answer([{ text: "18C" }]));
    await complete(gemini("gemini-4-carbon"), history([{ id: "x1" }, { id: "x2" }]), opts);
    expect(signaturesSent(0)).toEqual(["skip_thought_signature_validator", undefined]);
  });

  it("stay with the model that made them", async () => {
    fetchMock.mockResolvedValueOnce(
      answer([
        {
          functionCall: { name: "get_weather", args: { city: "Paris" }, id: "call-b" },
          thoughtSignature: SIGNATURE,
        },
      ]),
    );
    await complete(gemini("gemini-4-carbon"), hi, opts);
    fetchMock.mockResolvedValueOnce(answer([{ text: "18C" }]));
    const neon = history([{ id: "call-b" }], "gemini-4-neon");
    await complete(gemini("gemini-4-neon"), neon, opts);
    expect(signaturesSent(1)).toEqual(["skip_thought_signature_validator"]);
  });
});

describe("errorText", () => {
  it("starts a Google error with its status, as the other backends' do", async () => {
    fetchMock.mockResolvedValueOnce(failure(402, "Your prepayment credits are depleted."));
    const result = await complete(gemini("gemini-3.8-flash"), hi, opts);
    expect(result.stopReason).toBe("error");
    expect(errorText(result)).toBe("402: Your prepayment credits are depleted.");
  });

  it("leaves other messages alone", () => {
    const of = (errorMessage?: string) => errorText({ errorMessage } as AssistantMessage);
    expect(of('402: {"message":"Insufficient Balance"}')).toBe(
      '402: {"message":"Insufficient Balance"}',
    );
    expect(of("{not json")).toBe("{not json");
    expect(of('{"detail":"x"}')).toBe('{"detail":"x"}');
    expect(of(undefined)).toBeUndefined();
  });
});

describe("what a call costs", () => {
  /** `listed` stands in for the price in pi-ai's catalog. */
  async function cost(
    id: string,
    now: string,
    usage: Record<string, number>,
    listed?: { input: number; output: number; cacheRead: number },
  ) {
    vi.useFakeTimers({ now: new Date(now), toFake: ["Date"] });
    fetchMock.mockResolvedValueOnce(answer([{ text: "ok" }], usage));
    const model = gemini(id);
    const priced = { ...model, cost: { ...model.cost, ...listed } };
    return (await complete(priced, hi, opts)).usage.cost.total;
  }
  const million = {
    promptTokenCount: 1_000_000,
    candidatesTokenCount: 600_000,
    thoughtsTokenCount: 400_000,
  };

  it("counts thinking as output", async () => {
    expect(await cost("gemini-4-carbon", "2026-12-18T12:00:00Z", million)).toBeCloseTo(24);
  });

  it("doubles for 3.6 and 3.8 Flash on 2027-01-01, in a process started before", async () => {
    for (const id of ["gemini-3.6-flash", "gemini-3.8-flash"]) {
      expect(await cost(id, "2026-12-31T23:59:00Z", million), id).toBeCloseTo(4.5);
      expect(await cost(id, "2027-01-01T00:00:00Z", million), id).toBeCloseTo(9);
    }
  });

  it("follows Google's date whether pi-ai lists the new price late or early", async () => {
    const usage = { ...million, cachedContentTokenCount: 400_000 };
    const late = { input: 0.75, output: 3.75, cacheRead: 0.075 };
    const early = { input: 1.5, output: 7.5, cacheRead: 0.15 };
    for (const listed of [late, early]) {
      const before = await cost("gemini-3.8-flash", "2026-12-31T23:59:00Z", usage, listed);
      const after = await cost("gemini-3.8-flash", "2027-01-01T00:00:00Z", usage, listed);
      expect(before).toBeCloseTo(0.45 + 0.03 + 3.75, 6);
      expect(after).toBeCloseTo(0.9 + 0.06 + 7.5, 6);
    }
  });

  it("leaves a price Google hasn't announced to pi-ai's catalog", async () => {
    const listed = { input: 1, output: 5, cacheRead: 0.1 };
    for (const now of ["2026-12-31T23:59:00Z", "2027-01-01T00:00:00Z"]) {
      expect(await cost("gemini-3.8-flash", now, million, listed), now).toBeCloseTo(6);
    }
  });

  it("takes Gemini 4's uncached input as written to the cache from 2027-01-12", async () => {
    const usage = { promptTokenCount: 10_000, cachedContentTokenCount: 4_000 };
    const before = await cost("gemini-4-carbon", "2027-01-11T23:59:00Z", usage);
    const after = await cost("gemini-4-carbon", "2027-01-12T00:00:00Z", usage);
    expect(before).toBeCloseTo(0.024 + 0.0008, 6);
    expect(after).toBeCloseTo(0.03 + 0.0008, 6);
    // Too short to be cached, and not a Gemini 4 model.
    const short = { promptTokenCount: 4_095 };
    expect(await cost("gemini-4-carbon", "2027-01-12T00:00:00Z", short)).toBeCloseTo(0.01638, 6);
    expect(await cost("gemini-3.5-flash-lite", "2027-01-12T00:00:00Z", usage)).toBeCloseTo(
      0.00192,
      6,
    );
  });
});

describe("observeCalls", () => {
  const usage = { promptTokenCount: 1000, candidatesTokenCount: 100 };

  it("sees a stream nobody reads to the end", async () => {
    const seen = vi.fn();
    observeCalls(seen);
    fetchMock.mockResolvedValueOnce(answer([{ text: "a long answer" }], usage));
    for await (const _ of stream(gemini("gemini-4-carbon"), hi, opts)) break;
    await vi.waitFor(() => expect(seen).toHaveBeenCalledTimes(1));
    expect(seen.mock.calls[0]?.[0].id).toBe("gemini-4-carbon");
    expect(seen.mock.calls[0]?.[1].usage.cost.total).toBeCloseTo(0.006);
  });

  it("sees failures", async () => {
    const seen = vi.fn();
    observeCalls(seen);
    fetchMock.mockResolvedValueOnce(failure(402, "depleted"));
    await complete(gemini("gemini-4-carbon"), hi, opts);
    expect(seen.mock.calls[0]?.[1].stopReason).toBe("error");
  });
});

describe("chat completions on Gemini", () => {
  const resolved = (id = "gemini-4-carbon"): ResolvedModel => ({
    id,
    model: gemini(id),
    provider: "google",
    capability: "chat",
    apiKey: "AQ.test",
  });
  const tool = (name: string) => ({
    type: "function",
    function: { name, parameters: { type: "object", properties: {} } },
  });
  const ask = (body: Record<string, unknown> = {}) =>
    createCompletion(
      resolved(),
      ChatCompletionRequestSchema.parse({
        model: "gemini-4-carbon",
        messages: [{ role: "user", content: "hi" }],
        ...body,
      }),
    );
  const sent = () => JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));

  it("answers, with what it cost", async () => {
    fetchMock.mockResolvedValueOnce(
      answer([{ text: "hello" }], { promptTokenCount: 1000, candidatesTokenCount: 100 }),
    );
    const res = await ask({ reasoning_effort: "low", temperature: 0.2 });
    expect(res.choices[0]?.message.content).toBe("hello");
    expect(res.usage.cost_usd).toBe(0.006);
    expect(sent().generationConfig).toMatchObject({
      temperature: 0.2,
      thinkingConfig: { thinkingLevel: "LOW" },
    });
  });

  it("forces a tool with Gemini's own mode, offering only the one named", async () => {
    fetchMock.mockImplementation(async () =>
      answer([{ functionCall: { name: "b", args: {}, id: "c" }, thoughtSignature: SIGNATURE }]),
    );
    await ask({
      tools: [tool("a"), tool("b")],
      tool_choice: { type: "function", function: { name: "b" } },
    });
    expect(sent().toolConfig.functionCallingConfig.mode).toBe("ANY");
    expect(sent().tools[0].functionDeclarations.map((f: { name: string }) => f.name)).toEqual([
      "b",
    ]);
    fetchMock.mockClear();
    await ask({ tools: [tool("a"), tool("b")], tool_choice: "required" });
    expect(sent().toolConfig.functionCallingConfig.mode).toBe("ANY");
    expect(sent().tools[0].functionDeclarations).toHaveLength(2);
  });

  it.each([
    [402, "Your prepayment credits are depleted.", 429, "insufficient_quota"],
    [429, "You exceeded your current quota", 429, "rate_limit_exceeded"],
    [400, "Invalid value at 'contents'", 400, "invalid_input"],
    [400, "API key not valid. Please pass a valid API key.", 500, "server_error"],
    [
      400,
      "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575).",
      400,
      "context_length_exceeded",
    ],
    [503, "The model is overloaded.", 500, "server_error"],
  ])("turns Google's %i %j into a %i %s", async (code, message, status, errorCode) => {
    fetchMock.mockImplementation(async () => failure(code, message));
    const err = await ask().catch((e: unknown) => e as BackendError);
    expect(err).toMatchObject({ httpStatus: status, errorCode });
    expect((err as BackendError).message).toContain(message);
  });

  it("reports an answer or a prompt Google's filters stop as content_filter", async () => {
    fetchMock.mockResolvedValueOnce(answer([], {}, "SAFETY"));
    expect((await ask()).choices[0]?.finish_reason).toBe("content_filter");

    const blocked = { promptFeedback: { blockReason: "PROHIBITED_CONTENT" } };
    fetchMock.mockResolvedValueOnce(
      new Response(`data: ${JSON.stringify(blocked)}\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      }),
    );
    expect((await ask()).choices[0]?.finish_reason).toBe("content_filter");
  });

  it("is validated thinking its least, with room for it", async () => {
    fetchMock.mockResolvedValueOnce(answer([{ text: "hello" }]));
    expect(await validateSingleModel(resolved(), 5000)).toMatchObject({ status: "ok" });
    expect(sent().generationConfig).toMatchObject({
      maxOutputTokens: 1024,
      thinkingConfig: { thinkingLevel: "LOW" },
    });
  });
});
