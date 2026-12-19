/**
 * An estimate of the money left on the Gemini API account. Google has no API for it: the real
 * numbers are only on AI Studio's Billing page (docs/gemini-provider.md). So someone enters them
 * (`PUT /v1/limits/google/balance`), and the gateway subtracts what each Gemini call costs at
 * list price and adds the monthly Google Cloud credit on its date. It holds as long as the
 * gateway is the key's only user, and entering the numbers again corrects any drift.
 *
 * The account holds two kinds of money. Google spends the credits first, but only lets them be
 * used while there is prepaid money: at $0 prepaid every key stops, whatever credit is left.
 */
import { type EstimatedBalance, getDb } from "../../lib/db.js";
import { log } from "../../lib/logger.js";
import { type AssistantMessage, errorText, type Model } from "../../lib/pi.js";
import type { AccountLimits, LimitStatus, Thresholds } from "./parse.js";

const PROVIDER = "google";

/** Each monthly credit lasts a year, so this many of them can be unspent at once. */
const CREDITS_ALIVE = 12;
/** Prepaid money lasts a year too; this long before it expires, the account is a warning. */
const EXPIRY_WARNING_DAYS = 30;
const DAY_MS = 86_400_000;

/** The account's money as entered; dates are `YYYY-MM-DD`, UTC. */
export interface GeminiBalance {
  prepaid: number;
  credits: number;
  /** When the prepaid money expires. Left out: the date already set is kept. */
  prepaid_expires?: string;
  /** A credit that arrives every month from this date. Left out: kept as is; null: none. */
  monthly_credit?: { amount: number; next_date: string } | null;
}

/** When Google last refused a call for lack of money; cleared by a call it answers. */
let refusedAt: number | undefined;

/** For tests. */
export function resetGeminiBalance(): void {
  refusedAt = undefined;
}

const today = () => new Date().toISOString().slice(0, 10);

/** The same day of the next month, or that month's last day when it has no such day. */
export function nextMonth(date: string, day: number): string {
  const [year = 0, month = 1] = date.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, lastDay))).toISOString().slice(0, 10);
}

/**
 * The stored estimate, with every monthly credit due by now added to what's left of the earlier
 * ones. The oldest are spent first, so what's unspent is always the latest credits: expiry a
 * year on comes down to never holding more than twelve.
 */
function load(): EstimatedBalance | undefined {
  const db = getDb();
  const stored = db.readEstimatedBalance(PROVIDER);
  if (!stored?.monthly || stored.monthly.nextDate > today()) return stored;
  const monthly = { ...stored.monthly };
  let { credits } = stored;
  while (monthly.nextDate <= today()) {
    credits = Math.max(credits, Math.min(credits + monthly.amount, CREDITS_ALIVE * monthly.amount));
    log.info(
      { event: "limits.credit_added", provider: PROVIDER, date: monthly.nextDate, credits },
      "Monthly Gemini credit added to the estimated balance",
    );
    monthly.nextDate = nextMonth(monthly.nextDate, monthly.day);
  }
  const updated = { ...stored, credits, monthly };
  db.writeEstimatedBalance(PROVIDER, updated);
  return updated;
}

/** Count from these numbers on: the ones AI Studio's Billing page shows now. */
export function setGeminiBalance(entered: GeminiBalance): void {
  const before = load();
  const { prepaid, credits, prepaid_expires, monthly_credit } = entered;
  let monthly = before?.monthly ?? null;
  if (monthly_credit !== undefined) {
    monthly = monthly_credit && {
      amount: monthly_credit.amount,
      nextDate: monthly_credit.next_date,
      day: Number(monthly_credit.next_date.slice(8)),
    };
  }
  getDb().writeEstimatedBalance(PROVIDER, {
    prepaid,
    credits,
    prepaidExpires: prepaid_expires ?? before?.prepaidExpires ?? null,
    monthly,
    enteredAt: Date.now(),
    spent: 0,
  });
  refusedAt = undefined;
}

/** Take a finished call's cost off the estimate (pi.ts's observeCalls). Never throws. */
export function recordGeminiCall(model: Model<string>, result: AssistantMessage): void {
  if (model.provider !== PROVIDER) return;
  if (result.stopReason !== "error" && result.stopReason !== "aborted") refusedAt = undefined;
  else if (/^402\b/.test(errorText(result) ?? "")) refusedAt = Date.now();
  const cost = result.usage?.cost?.total ?? 0;
  if (cost <= 0) return;
  try {
    const stored = load();
    if (!stored) return;
    const fromCredits = Math.min(cost, stored.credits);
    getDb().writeEstimatedBalance(PROVIDER, {
      ...stored,
      credits: stored.credits - fromCredits,
      prepaid: stored.prepaid - (cost - fromCredits),
      spent: stored.spent + cost,
    });
  } catch (err) {
    log.warn(
      { event: "limits.spend_failed", provider: PROVIDER, cost_usd: cost, err },
      "Couldn't take a Gemini call off the estimated balance",
    );
  }
}

const round = (n: number, digits: number) => Number(n.toFixed(digits));

/** The estimate as the account's limits, or undefined until a balance is entered. */
export function geminiLimits(t: Thresholds): AccountLimits | undefined {
  const stored = load();
  const refused = refusedAt ? { refused_at: new Date(refusedAt).toISOString() } : {};
  const limits = (
    verdict: LimitStatus,
    amount: number,
    details: Record<string, unknown>,
  ): AccountLimits => ({
    plan: "prepaid",
    status: verdict,
    windows: [],
    balance: { amount: round(amount, 2), currency: "USD", estimated: true },
    details: { ...details, ...refused },
  });
  // Nothing entered, but Google's own answer can still say the money is gone.
  if (!stored) return refusedAt ? limits("exhausted", 0, {}) : undefined;

  const { prepaid, credits, prepaidExpires, monthly } = stored;
  const expired = prepaidExpires !== null && prepaidExpires <= today();
  const usable = !refusedAt && !expired && prepaid > 0 ? prepaid + credits : 0;
  const expiresSoon =
    prepaidExpires !== null &&
    Date.parse(prepaidExpires) - Date.now() < EXPIRY_WARNING_DAYS * DAY_MS;
  let status: LimitStatus = "ok";
  if (usable <= 0) status = "exhausted";
  else if (usable < t.warnBalance || expiresSoon) status = "warning";
  return limits(status, usable, {
    prepaid: round(prepaid, 4),
    prepaid_expires: prepaidExpires,
    credits: round(credits, 4),
    monthly_credit: monthly && { amount: monthly.amount, next_date: monthly.nextDate },
    entered_at: new Date(stored.enteredAt).toISOString(),
    spent_since: round(stored.spent, 6),
    ...((expired || expiresSoon) && {
      note: `The prepaid money ${expired ? "expired" : "expires"} on ${prepaidExpires}. Without any, Google stops the key even if credits are left: buy more in AI Studio, then enter the new balance.`,
    }),
  });
}
