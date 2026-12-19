/** The estimated Gemini balance (src/services/limits/gemini.ts) and the route that sets it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/app";
import { openDb, setDb } from "../src/lib/db";
import { type AssistantMessage, getModels } from "../src/lib/pi";
import { nextMonth, recordGeminiCall, setGeminiBalance } from "../src/services/limits/gemini";
import { geminiAccountLimits, peekLimits, resetLimits } from "../src/services/limits/index";

const carbon = getModels("google").find((m) => m.id === "gemini-4-carbon");
if (!carbon) throw new Error("gemini-4-carbon not in the catalog");

function call(cost: number, over: Partial<AssistantMessage> = {}) {
  recordGeminiCall(
    carbon as NonNullable<typeof carbon>,
    {
      stopReason: "stop",
      usage: { cost: { total: cost } },
      ...over,
    } as AssistantMessage,
  );
}
const refuse = () =>
  call(0, {
    stopReason: "error",
    errorMessage: '{"error":{"code":402,"message":"Your prepayment credits are depleted."}}',
  });

const put = (body: unknown) =>
  app.request("/v1/limits/google/balance", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  setDb(openDb(":memory:"));
  resetLimits();
  vi.useFakeTimers({ now: new Date("2026-12-18T20:00:00Z"), toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  setDb(undefined);
});

/** $5 prepaid and $10 of credit, as on the day the account was set up. */
const START = { prepaid: 5, credits: 10, prepaid_expires: "2027-12-18" };
const MONTHLY = { amount: 10, next_date: "2027-01-18" };
const at = (iso: string) => vi.setSystemTime(new Date(iso));

describe("the estimate", () => {
  it("is unknown, with how to enter it, until a balance is entered", () => {
    call(1);
    const limits = geminiAccountLimits();
    expect(limits).toMatchObject({ status: "unknown", available: { kind: "unknown" } });
    expect(String(limits.details.hint)).toContain("PUT /v1/limits/google/balance");
  });

  it("is what was entered, less what the calls since cost", () => {
    call(3); // before: already in the numbers entered
    setGeminiBalance(START);
    call(0.25);
    call(1.5);
    const limits = geminiAccountLimits();
    expect(limits.available).toEqual({
      kind: "balance",
      amount: 13.25,
      currency: "USD",
      estimated: true,
    });
    expect(limits).toMatchObject({ status: "ok", source: "estimate", provider: "google" });
    expect(limits.details).toMatchObject({ prepaid: 5, credits: 8.25, spent_since: 1.75 });
  });

  it("spends the credits before the prepaid money", () => {
    setGeminiBalance(START);
    call(11);
    expect(geminiAccountLimits()).toMatchObject({
      balance: { amount: 4 },
      details: { prepaid: 4, credits: 0 },
    });
  });

  it("shows on a model too, for the log line", () => {
    setGeminiBalance(START);
    const resolved = { id: carbon.id, model: carbon, provider: "google", capability: "chat" };
    expect(peekLimits(resolved as never)?.available).toMatchObject({ amount: 15 });
  });

  it("counts the cost of a call that was cut off", () => {
    setGeminiBalance(START);
    call(0.5, { stopReason: "aborted" });
    expect(geminiAccountLimits().balance?.amount).toBe(14.5);
  });

  it("ignores other providers' calls", () => {
    setGeminiBalance(START);
    recordGeminiCall(
      { provider: "deepseek" } as never,
      {
        stopReason: "stop",
        usage: { cost: { total: 5 } },
      } as AssistantMessage,
    );
    expect(geminiAccountLimits().balance?.amount).toBe(15);
  });

  it("warns when it runs low and says when it's gone", () => {
    setGeminiBalance({ prepaid: 1.5, credits: 0 });
    call(0.6);
    expect(geminiAccountLimits().status).toBe("warning");
    call(0.95);
    expect(geminiAccountLimits()).toMatchObject({ status: "exhausted", balance: { amount: 0 } });
  });

  it("believes Google's 402 over its own count, until a call works again", () => {
    setGeminiBalance(START);
    refuse();
    expect(geminiAccountLimits()).toMatchObject({ status: "exhausted", balance: { amount: 0 } });
    call(0.01);
    expect(geminiAccountLimits()).toMatchObject({ status: "ok", balance: { amount: 14.99 } });
  });

  it("is exhausted on a 402 even when no balance was entered", () => {
    refuse();
    expect(geminiAccountLimits().status).toBe("exhausted");
  });
});

describe("the monthly credit", () => {
  it.each([3, 12])("is added to what's left, whatever that is: $%s spent", (spent) => {
    setGeminiBalance({ ...START, monthly_credit: MONTHLY });
    call(spent);
    at("2027-01-17T23:59:00Z");
    expect(geminiAccountLimits().balance?.amount).toBe(15 - spent);
    at("2027-01-18T00:00:00Z");
    expect(geminiAccountLimits().balance?.amount).toBe(25 - spent);
    // Once, however often it's read.
    expect(geminiAccountLimits().balance?.amount).toBe(25 - spent);
    expect(geminiAccountLimits().details.monthly_credit).toEqual({
      amount: 10,
      next_date: "2027-02-18",
    });
  });

  it("stops growing at twelve, because each expires after a year", () => {
    setGeminiBalance({ ...START, prepaid_expires: "2030-01-01", monthly_credit: MONTHLY });
    at("2027-11-18T00:00:00Z"); // the 12th
    expect(geminiAccountLimits().details.credits).toBe(120);
    at("2027-12-18T00:00:00Z"); // the 13th arrives as the 1st expires
    expect(geminiAccountLimits().details.credits).toBe(120);
    call(15);
    at("2028-01-18T00:00:00Z");
    expect(geminiAccountLimits().details.credits).toBe(115);
  });

  it("can't be used once the prepaid money is spent", () => {
    setGeminiBalance({ ...START, monthly_credit: MONTHLY });
    call(15);
    at("2027-01-18T00:00:00Z");
    expect(geminiAccountLimits()).toMatchObject({
      status: "exhausted",
      balance: { amount: 0 },
      details: { prepaid: 0, credits: 10 },
    });
  });

  it("stays set when only the balance is entered again, and stops on null", () => {
    setGeminiBalance({ ...START, monthly_credit: MONTHLY });
    setGeminiBalance({ prepaid: 5, credits: 9 });
    expect(geminiAccountLimits().details).toMatchObject({
      monthly_credit: MONTHLY,
      prepaid_expires: "2027-12-18",
    });
    setGeminiBalance({ prepaid: 5, credits: 9, monthly_credit: null });
    at("2027-02-01T00:00:00Z");
    expect(geminiAccountLimits().balance?.amount).toBe(14);
  });

  it("keeps its day through shorter months", () => {
    expect(nextMonth("2026-12-18", 18)).toBe("2027-01-18");
    expect(nextMonth("2027-01-31", 31)).toBe("2027-02-28");
    expect(nextMonth("2027-02-28", 31)).toBe("2027-03-31");
  });
});

describe("the prepaid money's expiry", () => {
  it("is a warning for the last 30 days, then stops the account whatever credit is left", () => {
    setGeminiBalance({ ...START, monthly_credit: MONTHLY });
    at("2027-11-18T00:00:00Z");
    expect(geminiAccountLimits()).toMatchObject({ status: "ok", balance: { amount: 125 } });
    at("2027-11-18T00:01:00Z");
    const soon = geminiAccountLimits();
    expect(soon).toMatchObject({ status: "warning", balance: { amount: 125 } });
    expect(String(soon.details.note)).toContain("expires on 2027-12-18");
    at("2027-12-18T00:00:00Z");
    expect(geminiAccountLimits()).toMatchObject({
      status: "exhausted",
      balance: { amount: 0 },
      details: { credits: 120 },
    });
  });
});

describe("PUT /v1/limits/google/balance", () => {
  it("sets the balance and the credit, and answers with the limits", async () => {
    const res = await put({ ...START, monthly_credit: MONTHLY });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      provider: "google",
      status: "ok",
      balance: { amount: 15, currency: "USD", estimated: true },
      details: { prepaid: 5, credits: 10, monthly_credit: MONTHLY },
    });
  });

  it.each([
    [{ credits: 10 }, "prepaid"],
    [{ prepaid: -1, credits: 10 }, "prepaid"],
    [
      { ...START, monthly_credit: { amount: 10, next_date: "2027-02-30" } },
      "monthly_credit.next_date",
    ],
    [
      { ...START, monthly_credit: { amount: 10, next_date: "2026-12-18" } },
      "monthly_credit.next_date",
    ],
  ])("refuses %j", async (body, param) => {
    const res = await put(body);
    expect(res.status).toBe(400);
    expect((await res.json()).error.param).toBe(param);
    expect(geminiAccountLimits().status).toBe("unknown");
  });
});
