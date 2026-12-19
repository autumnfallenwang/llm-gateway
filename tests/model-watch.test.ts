import { describe, expect, it } from "vitest";
import { diffSnapshots, type Snapshot, snapshot } from "../scripts/model-watch";
import { getModels } from "../src/lib/pi";

function catalog(piAi: string, models: Partial<Snapshot["models"]>): Snapshot {
  return {
    piAi,
    models: { anthropic: {}, "openai-codex": {}, deepseek: {}, google: {}, ...models },
  };
}

const luna = { id: "gpt-6-luna", name: "GPT-6 Luna", contextWindow: 272000 };
const astra = { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", contextWindow: 272000 };
const flash = { id: "deepseek-flash", name: "DeepSeek Flash", reasoning: true };

describe("model watch snapshot", () => {
  it("lists what the gateway registers for each family, as JSON", () => {
    const snap = snapshot();
    expect(snap.piAi).toMatch(/^\d+\.\d+\.\d+/);
    for (const provider of ["anthropic", "openai-codex", "deepseek", "google"] as const) {
      const ids = getModels(provider).map((m) => m.id);
      expect(ids.length).toBeGreaterThan(0);
      expect(Object.keys(snap.models[provider]).sort()).toEqual(ids.sort());
    }
    // The gateway's corrections apply: Codex refuses temperature on every model.
    const gpt = Object.values(snap.models["openai-codex"])[0] as { compat?: object };
    expect(gpt.compat).toMatchObject({ supportsTemperature: false });
  });
});

describe("diffSnapshots", () => {
  it("finds a new model, with its family and name", () => {
    const diff = diffSnapshots(
      catalog("1.8.0", { "openai-codex": { "gpt-6-luna": luna } }),
      catalog("1.10.0", { "openai-codex": { "gpt-6-luna": luna, "gpt-6.3-astra": astra } }),
    );
    expect(diff.added).toEqual([
      { provider: "openai-codex", id: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
    ]);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toEqual([]);
    expect(diff.headline).toBe("new models gpt-6.3-astra");
    expect(diff.markdown).toContain("pi-ai 1.8.0 → 1.10.0");
    expect(diff.markdown).toContain("- GPT: `gpt-6.3-astra` (GPT-6.3 Astra)");
    expect(diff.markdown).toContain("Removed models: none");
  });

  it("finds removed models and changed catalog fields", () => {
    const diff = diffSnapshots(
      catalog("1.8.0", {
        "openai-codex": { "gpt-6-luna": luna, "gpt-6.3-astra": astra },
        deepseek: { "deepseek-flash": flash },
      }),
      catalog("1.9.0", {
        "openai-codex": { "gpt-6-luna": { ...luna, contextWindow: 500000, rank: 1 } },
        deepseek: { "deepseek-flash": flash },
      }),
    );
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([{ provider: "openai-codex", id: "gpt-6.3-astra" }]);
    expect(diff.changed).toEqual([
      { provider: "openai-codex", id: "gpt-6-luna", fields: ["contextWindow", "rank"] },
    ]);
    expect(diff.headline).toBe("removed gpt-6.3-astra");
    expect(diff.markdown).toContain("- GPT: `gpt-6-luna`: contextWindow, rank");
    expect(diff.markdown).toContain("New models: none");
  });

  it("names new and removed models together in the headline", () => {
    const diff = diffSnapshots(
      catalog("1.8.0", { anthropic: { "claude-sonnet-4-5": { id: "claude-sonnet-4-5" } } }),
      catalog("1.9.0", { "openai-codex": { "gpt-6.3-astra": astra } }),
    );
    expect(diff.headline).toBe("new models gpt-6.3-astra; removed claude-sonnet-4-5");
  });

  it("has an empty headline when only catalog entries changed", () => {
    const diff = diffSnapshots(
      catalog("1.8.0", { deepseek: { "deepseek-flash": flash } }),
      catalog("1.9.0", { deepseek: { "deepseek-flash": { ...flash, rank: 2 } } }),
    );
    expect(diff.changed).toHaveLength(1);
    expect(diff.headline).toBe("");
  });

  it("treats a family missing from the old snapshot as all new", () => {
    const { deepseek: _, ...older } = catalog("1.8.0", {}).models;
    const before = { piAi: "1.8.0", models: older } as Snapshot;
    const diff = diffSnapshots(before, catalog("1.9.0", { deepseek: { "deepseek-flash": flash } }));
    expect(diff.added.map((c) => c.id)).toEqual(["deepseek-flash"]);
  });
});
