# Gemini provider (Phase 20)

Google's Gemini models in llmgw, behind the same API as the Claude, GPT, DeepSeek and Ollama ones. Built 2026-12-18 (branch `feat/gemini-provider`, 0.10.0).

Like DeepSeek it is **metered**: a static API key, paid per token. What pays for it is the $10 of Google Cloud credit a Google AI Pro plan includes each month, plus a little prepaid money.

## Why an API key and not the Pro login

Google's terms forbid using the Gemini CLI or Antigravity login in other software, and its pilot for using plans in other apps covers personal Ultra plans only, a fixed list of apps, and no proxies (checked 2026-12-12 and 2026-12-18). So the gateway never touches `~/.gemini`. The plan's credit paying for an ordinary API key is the supported way.

## The money

Two kinds sit on one Google Cloud billing account, and AI Studio's [Billing page](https://aistudio.google.com/billing) shows both:

| | "Credit balance" | "eligible GCP credits" |
|---|---|---|
| What | Prepaid money ($5 minimum) | The plan's $10 a month, through the Google Developer Program |
| Arrives | When bought (auto-reload is off) | Each month, on the day of the month the benefit was first claimed |
| Lasts | A year from purchase | A year from each grant; unspent credit stays when the next arrives, so at most 12 × $10 |
| Spent | Second | First |

- **At $0 prepaid every key stops, whatever credit is left** (HTTP 402; the gateway answers 429 `insufficient_quota`). So the prepaid money has to be renewed before its year is up even if it's never spent.
- The card isn't charged again and the key doesn't fall back to the free tier. Google's billing runs about 10 minutes behind, so a small overrun can show as a negative balance, taken off the next purchase.
- Google doesn't say what happens to credit already granted when the plan ends.
- AI Studio's [Spend page](https://aistudio.google.com/spend) has an optional monthly cap per project ("Experimental", about 10 minutes behind). Usage the credit pays for counts towards it, and it resets on the 1st (Pacific time), not on the credit's date.

Sources: [billing](https://aistudio.google.com/docs/billing), [Developer Program benefits FAQ](https://developers.google.com/profile/help/benefits).

## The estimated balance

Google has no API for either number, so `GET /v1/limits` can't read the balance as it does DeepSeek's. The gateway estimates it (`src/services/limits/gemini.ts`, SQLite table `estimated_balance`) and marks it `estimated: true`, `source: "estimate"`:

- Someone enters what the Billing page shows; entering it again corrects any drift:

  ```sh
  curl -X PUT http://llmgw.llmgw.svc.cluster.local/v1/limits/google/balance \
    -H 'Content-Type: application/json' \
    -d '{"prepaid": 5, "credits": 10, "prepaid_expires": "2027-12-18",
         "monthly_credit": {"amount": 10, "next_date": "2027-01-18"}}'
  ```

  `prepaid_expires` and `monthly_credit` are kept when left out; `"monthly_credit": null` stops the credit (say, when the plan ends).
- **Every Gemini call comes off it**, from credits first: completions, validations, calls that fail partway. `src/lib/pi.ts` reports each call's outcome (`observeCalls`), so an answer whose app hung up is counted too.
- **The monthly credit is added** to what's left on its date, up to twelve of them.
- **Status:** `warning` below `LIMITS_WARN_BALANCE` or within 30 days of the prepaid money expiring, `exhausted` when no prepaid money is left, it expired, or Google answered 402 (until a call works again).

**How close it is.** Google reports the exact tokens of every answer, thinking included, and the catalog's prices match its price page for the seven registered models it lists. The first day's testing came to about $0.95 by those prices and $0.93 on the Billing page, whose costs can arrive more than 24 hours late. It is only right while the gateway is the key's only user, and prices it doesn't know about make it drift. `src/lib/pi.ts` has the announced ones:

- `gemini-3.6-flash` and `gemini-3.8-flash` double on 2027-01-01 (`PRICE_CHANGES`). The date decides, not pi-ai's catalog, which can be late or early: 1.11.0 listed the new price on 2026-12-21.
- From 2027-01-12 Gemini 4 charges 1.25× input for what it writes to its automatic cache, for prompts of 4,096 tokens and up. Responses have no documented count of those tokens, so all of such a prompt's uncached input is priced that way: the estimate can come out low, not high.

Later price changes need a pi-ai upgrade; the daily model watch only acts on new and removed models, so one waits for Dependabot's weekly PR.

## Decisions

1. **The key lives in `~/.gemini-api/api_key`** (600, in a 700 directory), read like DeepSeek's: at boot, and again when the file changes. The chart mounts the directory read-only, so **it must exist on the host before the chart change is merged**. No file, no Gemini models.
2. **`owned_by: "google"`**, pi-ai's `google` provider (the Gemini API; Vertex isn't used).
3. **Which models** (`offered` in `src/lib/pi.ts`): numbered Gemini models, less
   - the ones closed to new accounts, which Google still lists (`gemini-4-argon`, `gemini-2.5-*`: 404 "no longer available to new users");
   - `gemini-3.5-flash` and `gemini-3.7-flash`, which Google answers with 3.6 and 3.8 Flash;
   - the `-latest` aliases, `-customtools`, Gemma, deep-research and robotics models.

   `gemini-3.1-flash-lite` is dropped on 2027-05-07, its shutdown date. New models arrive with the daily model watch.
4. **Replies are capped at a third of the model's maximum** when the request sets no `max_tokens`, as Claude's are. One `gemini-3.1-pro-preview` call that usually thinks for 100–350 tokens ran for over 4 minutes and about $0.80, the price of the model's whole 65,536-token maximum; six repeats were normal. The cap makes the worst case about $0.26 on that model.
5. **Thinking can't be turned off** on any registered model: `reasoning_effort: "none"` is the model's lowest level. `max_tokens` covers thinking too, so validation allows 1,024 tokens instead of 32.

## Quirks handled in `src/lib/pi.ts`

- **Thought signatures.** Gemini 3 and later sign a turn's first tool call and answer 400 when the conversation brings it back unsigned. OpenAI's format has no field for the signature, so apps always lose it. The gateway keeps the last 1,000 in memory and puts them back; for a call it doesn't know (another model's, or from before a restart) it sends Google's documented `skip_thought_signature_validator` marker.
- **Error messages** are a bare JSON body, without the HTTP status the other SDKs put first; `errorText` adds it, so 402, 429 and 400 map as they do elsewhere. A bad key is a 400 from Google, but a 500 from the gateway: it isn't the caller's mistake.
- **Forced tools** use Gemini's `ANY` mode, which works while thinking.
- **Filtered answers and prompts** (`SAFETY`, `PROHIBITED_CONTENT`, …) are `finish_reason: "content_filter"`, as Claude's refusals are.

## Tests

`tests/gemini.test.ts` (pi-ai's real Google backend against a fake API), `tests/gemini-balance.test.ts`, and `npm run test:gemini-poc`: opt-in, about 45 live requests for about ten cents, which the deployed gateway's estimate doesn't see.
