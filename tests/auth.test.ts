import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AppDb, getDb, openDb, setDb } from "../src/lib/db";
import { refreshAnthropicToken } from "../src/lib/pi";
import {
  ensureAnthropicFresh,
  ensureHostCredentialsFresh,
  getAnthropicKey,
  getCodexKey,
  getCredentialStatus,
  getDeepseekKey,
  loadCredentials,
} from "../src/services/auth";

vi.mock("../src/lib/pi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/pi")>();
  return {
    ...actual,
    refreshAnthropicToken: vi.fn(),
  };
});

const mockedRefresh = vi.mocked(refreshAnthropicToken);

// ── Helpers ─────────────────────────────────────────────────────────────────

let tempDir: string;
let db: AppDb;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "auth-test-"));
  db = openDb(":memory:");
  setDb(db);
  mockedRefresh.mockReset();
});

afterEach(async () => {
  db.close();
  await rm(tempDir, { recursive: true, force: true });
});

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.fakesig`;
}

function seedPath(): string {
  return join(tempDir, "seed.json");
}

function codexPath(): string {
  return join(tempDir, "codex.json");
}

function deepseekPath(): string {
  return join(tempDir, "deepseek_api_key");
}

function geminiPath(): string {
  return join(tempDir, "gemini_api_key");
}

function makeAnthropicFile(opts: { access: string; refresh: string; expiresAt: number }): string {
  return JSON.stringify({
    claudeAiOauth: {
      accessToken: opts.access,
      refreshToken: opts.refresh,
      expiresAt: opts.expiresAt,
    },
  });
}

function seedDbCreds(opts: { access: string; refresh: string; expiresAt: number }): void {
  db.writeCredentialChain("anthropic", {
    access: opts.access,
    refresh: opts.refresh,
    expires: opts.expiresAt,
  });
}

async function writeSeed(opts: {
  access: string;
  refresh: string;
  expiresAt: number;
}): Promise<void> {
  await writeFile(seedPath(), makeAnthropicFile(opts));
}

async function loadAll(): Promise<void> {
  await loadCredentials({
    anthropicSeedPath: seedPath(),
    codexCredentialsPath: codexPath(),
    deepseekCredentialsPath: deepseekPath(),
    geminiCredentialsPath: geminiPath(),
  });
}

// ── Bootstrap from DB (no refresh) ─────────────────────────────────────────

describe("loadCredentials: Anthropic DB bootstrap", () => {
  it("loads from DB when present, no refresh fires", async () => {
    seedDbCreds({
      access: "cached-tok",
      refresh: "cached-refresh",
      expiresAt: Date.now() + 3_600_000,
    });
    await loadAll();

    expect(getAnthropicKey()).toBe("cached-tok");
    expect(mockedRefresh).not.toHaveBeenCalled();
  });

  it("loads expired DB token without refreshing during bootstrap", async () => {
    seedDbCreds({
      access: "expired-tok",
      refresh: "cached-refresh",
      expiresAt: Date.now() - 60_000,
    });
    await loadAll();

    expect(getAnthropicKey()).toBe("expired-tok");
    expect(mockedRefresh).not.toHaveBeenCalled();
    const status = getCredentialStatus();
    expect(status.anthropic.expired).toBe(true);
    expect(status.anthropic.available).toBe(true);
  });

  it("ignores seed when DB is populated", async () => {
    seedDbCreds({
      access: "from-db",
      refresh: "db-refresh",
      expiresAt: Date.now() + 3_600_000,
    });
    await writeSeed({
      access: "from-seed",
      refresh: "seed-refresh",
      expiresAt: Date.now() + 3_600_000,
    });
    await loadAll();

    expect(getAnthropicKey()).toBe("from-db");
    expect(mockedRefresh).not.toHaveBeenCalled();
  });
});

// ── Bootstrap from seed (force refresh on first start) ─────────────────────

describe("loadCredentials: Anthropic seed bootstrap", () => {
  it("refreshes immediately on seed bootstrap and writes the result to DB", async () => {
    await writeSeed({
      access: "seed-tok",
      refresh: "seed-refresh",
      expiresAt: Date.now() + 3_600_000,
    });
    mockedRefresh.mockResolvedValue({
      access: "minted-tok",
      refresh: "minted-refresh",
      expires: Date.now() + 2_700_000,
    });

    await loadAll();

    expect(mockedRefresh).toHaveBeenCalledTimes(1);
    expect(mockedRefresh).toHaveBeenCalledWith("seed-refresh");
    expect(getAnthropicKey()).toBe("minted-tok");

    // DB row written with the new chain
    const stored = getDb().readCredentialChain("anthropic");
    expect(stored?.access).toBe("minted-tok");
    expect(stored?.refresh).toBe("minted-refresh");
  });

  it("falls back to seed token when initial refresh fails", async () => {
    await writeSeed({
      access: "seed-tok",
      refresh: "seed-refresh",
      expiresAt: Date.now() + 3_600_000,
    });
    mockedRefresh.mockRejectedValue(new Error("network down"));

    await loadAll();

    // Refresh attempted but failed; we keep the seed token in memory
    expect(mockedRefresh).toHaveBeenCalledTimes(1);
    expect(getAnthropicKey()).toBe("seed-tok");
  });

  it("treats seed without refreshToken as missing credentials", async () => {
    await writeFile(
      seedPath(),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok-without-refresh" } }),
    );

    await loadAll();

    expect(getAnthropicKey()).toBeUndefined();
    expect(mockedRefresh).not.toHaveBeenCalled();
  });

  it("returns undefined when neither DB row nor seed exists", async () => {
    await loadAll();

    expect(getAnthropicKey()).toBeUndefined();
    expect(mockedRefresh).not.toHaveBeenCalled();
  });

  it("returns undefined for malformed JSON without throwing", async () => {
    await writeFile(seedPath(), "not json{{{");
    await loadAll();

    expect(getAnthropicKey()).toBeUndefined();
    expect(mockedRefresh).not.toHaveBeenCalled();
  });
});

// ── ensureAnthropicFresh: lazy refresh + single-flight mutex ───────────────

describe("ensureAnthropicFresh", () => {
  it("skips refresh when token is fresh", async () => {
    seedDbCreds({
      access: "fresh-tok",
      refresh: "fresh-refresh",
      expiresAt: Date.now() + 3_600_000,
    });
    await loadAll();

    await ensureAnthropicFresh();

    expect(mockedRefresh).not.toHaveBeenCalled();
    expect(getAnthropicKey()).toBe("fresh-tok");
  });

  it("refreshes when token is past expiry", async () => {
    seedDbCreds({
      access: "expired-tok",
      refresh: "expired-refresh",
      expiresAt: Date.now() - 60_000,
    });
    await loadAll();
    mockedRefresh.mockResolvedValue({
      access: "refreshed-tok",
      refresh: "refreshed-refresh",
      expires: Date.now() + 2_700_000,
    });

    await ensureAnthropicFresh();

    expect(mockedRefresh).toHaveBeenCalledTimes(1);
    expect(mockedRefresh).toHaveBeenCalledWith("expired-refresh");
    expect(getAnthropicKey()).toBe("refreshed-tok");
  });

  it("refreshes when token is within the safety skew", async () => {
    // expires 30s from now, well inside the 60s default skew
    seedDbCreds({
      access: "near-expiry-tok",
      refresh: "near-refresh",
      expiresAt: Date.now() + 30_000,
    });
    await loadAll();
    mockedRefresh.mockResolvedValue({
      access: "skew-refreshed",
      refresh: "skew-refresh-new",
      expires: Date.now() + 2_700_000,
    });

    await ensureAnthropicFresh();

    expect(mockedRefresh).toHaveBeenCalledTimes(1);
    expect(getAnthropicKey()).toBe("skew-refreshed");
  });

  it("deduplicates concurrent refreshes via single-flight mutex", async () => {
    seedDbCreds({
      access: "expired",
      refresh: "expired-refresh",
      expiresAt: Date.now() - 60_000,
    });
    await loadAll();

    let resolveRefresh!: (v: { access: string; refresh: string; expires: number }) => void;
    const refreshPromise = new Promise<{ access: string; refresh: string; expires: number }>(
      (resolve) => {
        resolveRefresh = resolve;
      },
    );
    mockedRefresh.mockReturnValue(refreshPromise);

    // Fire 10 concurrent ensureAnthropicFresh calls while refresh is in flight
    const calls = Array.from({ length: 10 }, () => ensureAnthropicFresh());
    // Yield once so the first call enters the in-flight branch
    await new Promise((r) => setImmediate(r));

    resolveRefresh({
      access: "single-refresh-tok",
      refresh: "single-refresh-new",
      expires: Date.now() + 2_700_000,
    });
    await Promise.all(calls);

    // All 10 calls deduplicated to one network round-trip
    expect(mockedRefresh).toHaveBeenCalledTimes(1);
    expect(getAnthropicKey()).toBe("single-refresh-tok");
  });

  it("writes refreshed creds back to the DB", async () => {
    seedDbCreds({
      access: "stale",
      refresh: "stale-refresh",
      expiresAt: Date.now() - 60_000,
    });
    await loadAll();
    const newExpiry = Date.now() + 2_700_000;
    mockedRefresh.mockResolvedValue({
      access: "written-tok",
      refresh: "written-refresh",
      expires: newExpiry,
    });

    await ensureAnthropicFresh();

    const stored = getDb().readCredentialChain("anthropic");
    expect(stored).toEqual({
      access: "written-tok",
      refresh: "written-refresh",
      expires: newExpiry,
    });
  });

  it("is a no-op when no Anthropic credentials are loaded", async () => {
    // No DB row, no seed file
    await loadAll();

    await expect(ensureAnthropicFresh()).resolves.toBeUndefined();
    expect(mockedRefresh).not.toHaveBeenCalled();
  });

  it("propagates refresh errors after clearing the in-flight mutex", async () => {
    seedDbCreds({
      access: "stale",
      refresh: "stale-refresh",
      expiresAt: Date.now() - 60_000,
    });
    await loadAll();
    mockedRefresh.mockRejectedValueOnce(new Error("upstream 500"));

    await expect(ensureAnthropicFresh()).rejects.toThrow("upstream 500");

    // Mutex cleared — a second call retries (and we let it succeed)
    mockedRefresh.mockResolvedValueOnce({
      access: "retry-tok",
      refresh: "retry-refresh",
      expires: Date.now() + 2_700_000,
    });
    await ensureAnthropicFresh();
    expect(mockedRefresh).toHaveBeenCalledTimes(2);
    expect(getAnthropicKey()).toBe("retry-tok");
  });
});

// ── Auto-heal: re-seed from host file when the refresh token is dead ────────

const INVALID_GRANT = new Error(
  'Anthropic token refresh failed: {"error": "invalid_grant", "error_description": "Refresh token not found or invalid"}',
);

describe("ensureAnthropicFresh: invalid_grant self-heal", () => {
  it("re-seeds from the host file when the stored refresh token is dead", async () => {
    // DB chain present but expired; its refresh token has been rotated out upstream.
    seedDbCreds({ access: "dead-tok", refresh: "db-refresh", expiresAt: Date.now() - 60_000 });
    await writeSeed({
      access: "seed-tok",
      refresh: "seed-refresh",
      expiresAt: Date.now() + 3_600_000,
    });
    await loadAll();

    mockedRefresh.mockRejectedValueOnce(INVALID_GRANT).mockResolvedValueOnce({
      access: "reseeded-tok",
      refresh: "reseeded-refresh",
      expires: Date.now() + 2_700_000,
    });

    await ensureAnthropicFresh();

    // First attempt used the dead DB token, then we re-seeded and refreshed the host token.
    expect(mockedRefresh).toHaveBeenNthCalledWith(1, "db-refresh");
    expect(mockedRefresh).toHaveBeenNthCalledWith(2, "seed-refresh");
    expect(getAnthropicKey()).toBe("reseeded-tok");

    // The freshly minted chain is persisted so it survives a restart.
    const stored = getDb().readCredentialChain("anthropic");
    expect(stored?.refresh).toBe("reseeded-refresh");
  });

  it("surfaces an actionable error when the host seed carries the same dead token", async () => {
    // DB and seed share the same (now-dead) refresh token — the host login itself expired.
    seedDbCreds({ access: "dead", refresh: "shared-dead", expiresAt: Date.now() - 60_000 });
    await writeSeed({
      access: "seed-tok",
      refresh: "shared-dead",
      expiresAt: Date.now() + 3_600_000,
    });
    await loadAll();

    mockedRefresh.mockRejectedValue(INVALID_GRANT);

    await expect(ensureAnthropicFresh()).rejects.toThrow(/host seed is stale/);
    // Detected the seed is stale without burning a second refresh round-trip.
    expect(mockedRefresh).toHaveBeenCalledTimes(1);
  });

  it("surfaces the error when the re-seeded token is also rejected", async () => {
    // Host login genuinely dead: seed carries a different token, but it too is invalid.
    seedDbCreds({ access: "dead", refresh: "db-refresh", expiresAt: Date.now() - 60_000 });
    await writeSeed({
      access: "seed-tok",
      refresh: "seed-refresh",
      expiresAt: Date.now() + 3_600_000,
    });
    await loadAll();

    mockedRefresh.mockRejectedValue(INVALID_GRANT);

    await expect(ensureAnthropicFresh()).rejects.toThrow(/invalid_grant/);
    expect(mockedRefresh).toHaveBeenCalledTimes(2); // tried DB token, then seed token
  });

  it("does not re-seed for non-invalid_grant errors", async () => {
    seedDbCreds({ access: "stale", refresh: "db-refresh", expiresAt: Date.now() - 60_000 });
    await writeSeed({
      access: "seed-tok",
      refresh: "seed-refresh",
      expiresAt: Date.now() + 3_600_000,
    });
    await loadAll();

    mockedRefresh.mockRejectedValue(new Error("upstream 500"));

    await expect(ensureAnthropicFresh()).rejects.toThrow("upstream 500");
    // A transient upstream failure must not consume the seed's single-use refresh token.
    expect(mockedRefresh).toHaveBeenCalledTimes(1);
  });
});

// ── Codex (read-only: the host's Codex client refreshes auth.json) ─────────

describe("ensureHostCredentialsFresh: Codex", () => {
  const login = (exp: number) => makeJwt({ sub: "user", exp });
  const hourFromNow = () => Math.floor(Date.now() / 1000) + 3600;

  // A rewrite within the same millisecond keeps the mtime, so move it explicitly.
  async function rewrite(token: string, mtimeSecs: number) {
    await writeFile(codexPath(), JSON.stringify({ tokens: { access_token: token } }));
    await utimes(codexPath(), mtimeSecs, mtimeSecs);
  }

  it("picks up a token the host's Codex client refreshed", async () => {
    const before = login(hourFromNow());
    await rewrite(before, 1_000_000);
    await loadAll();
    expect(getCodexKey()).toBe(before);

    const after = login(hourFromNow() + 864_000);
    await rewrite(after, 2_000_000);
    await ensureHostCredentialsFresh("codex");

    expect(getCodexKey()).toBe(after);
  });

  it("doesn't re-read a file that hasn't changed", async () => {
    const token = login(hourFromNow());
    await rewrite(token, 1_000_000);
    await loadAll();

    // Same mtime, different bytes: proof the file wasn't read again.
    await rewrite(login(hourFromNow() + 1), 1_000_000);
    await ensureHostCredentialsFresh("codex");

    expect(getCodexKey()).toBe(token);
  });

  it("keeps the token it has when the file goes missing", async () => {
    const token = login(hourFromNow());
    await rewrite(token, 1_000_000);
    await loadAll();
    await rm(codexPath());

    await ensureHostCredentialsFresh("codex");

    expect(getCodexKey()).toBe(token);
  });

  it("registers a login that appears after boot", async () => {
    await loadAll();
    expect(getCodexKey()).toBeUndefined();

    const token = login(hourFromNow());
    await rewrite(token, 1_000_000);
    await ensureHostCredentialsFresh("codex");

    expect(getCodexKey()).toBe(token);
  });
});

describe("DeepSeek API key", () => {
  // A rewrite within the same millisecond keeps the mtime, so move it explicitly.
  async function writeKey(contents: string, mtimeSecs: number) {
    await writeFile(deepseekPath(), contents);
    await utimes(deepseekPath(), mtimeSecs, mtimeSecs);
  }

  it("loads the key from a plain-text file, trimming the newline", async () => {
    await writeKey("sk-test-key\n", 1_000_000);
    await loadAll();
    expect(getDeepseekKey()).toBe("sk-test-key");
    expect(getCredentialStatus().deepseek).toEqual({
      available: true,
      expired: false,
      expiresAt: undefined,
    });
  });

  it("has no key without the file, and doesn't throw", async () => {
    await loadAll();
    expect(getDeepseekKey()).toBeUndefined();
    expect(getCredentialStatus().deepseek.available).toBe(false);
  });

  it("has no key in an empty file", async () => {
    await writeKey("  \n", 1_000_000);
    await loadAll();
    expect(getDeepseekKey()).toBeUndefined();
  });

  it("picks up a rotated key without a restart", async () => {
    await writeKey("sk-old", 1_000_000);
    await loadAll();
    await writeKey("sk-new", 2_000_000);

    await ensureHostCredentialsFresh("deepseek");

    expect(getDeepseekKey()).toBe("sk-new");
  });

  it("is left alone when only the Codex login is refreshed", async () => {
    await writeKey("sk-old", 1_000_000);
    await loadAll();
    await writeKey("sk-new", 2_000_000);

    await ensureHostCredentialsFresh("codex");

    expect(getDeepseekKey()).toBe("sk-old");
  });
});

describe("loadCredentials: Codex", () => {
  it("loads valid Codex credentials", async () => {
    const jwt = makeJwt({ sub: "user", exp: Math.floor(Date.now() / 1000) + 3600 });
    await writeFile(codexPath(), JSON.stringify({ tokens: { access_token: jwt } }));

    await loadAll();

    expect(getCodexKey()).toBe(jwt);
  });

  it("returns undefined for missing Codex file without throwing", async () => {
    await loadAll();
    expect(getCodexKey()).toBeUndefined();
  });

  it("returns undefined for malformed Codex JSON without throwing", async () => {
    await writeFile(codexPath(), "also broken");
    await loadAll();
    expect(getCodexKey()).toBeUndefined();
  });

  it("marks expired Codex JWT but still returns the key", async () => {
    const jwt = makeJwt({ sub: "user", exp: Math.floor(Date.now() / 1000) - 60 });
    await writeFile(codexPath(), JSON.stringify({ tokens: { access_token: jwt } }));

    await loadAll();

    expect(getCodexKey()).toBe(jwt);
    const status = getCredentialStatus();
    expect(status.codex.expired).toBe(true);
    expect(status.codex.available).toBe(true);
  });
});

// ── Credential status shape ────────────────────────────────────────────────

describe("getCredentialStatus", () => {
  it("reports correct shape across providers", async () => {
    const anthropicExpiry = Date.now() + 3_600_000;
    seedDbCreds({ access: "tok-a", refresh: "ref-a", expiresAt: anthropicExpiry });

    const codexExp = Math.floor(Date.now() / 1000) + 3600;
    const jwt = makeJwt({ sub: "user", exp: codexExp });
    await writeFile(codexPath(), JSON.stringify({ tokens: { access_token: jwt } }));

    await loadAll();

    const status = getCredentialStatus();

    expect(status.anthropic).toEqual({
      available: true,
      expired: false,
      expiresAt: anthropicExpiry,
    });

    expect(status.codex.available).toBe(true);
    expect(status.codex.expired).toBe(false);
    expect(status.codex.expiresAt).toBe(codexExp * 1000);
  });
});
