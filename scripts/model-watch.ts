/**
 * The daily model watch (.github/workflows/model-watch.yml). The gateway registers whatever
 * pi-ai's catalog lists for Claude, GPT, DeepSeek and Gemini, so a new model arrives with a pi-ai
 * upgrade, and a model pi-ai drops is delisted by one. The workflow takes a snapshot before and
 * after installing the newest pi-ai and compares them here: a new or removed model means the
 * upgrade goes ahead (`headline` is non-empty).
 *
 *   tsx scripts/model-watch.ts snapshot > before.json
 *   tsx scripts/model-watch.ts diff before.json after.json > diff.json
 *
 * The snapshot goes through src/lib/pi.ts's getModels, so it is what the gateway registers:
 * retired models left out, catalog corrections applied.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { getModels } from "../src/lib/pi";

export const FAMILIES = {
  anthropic: "Claude",
  "openai-codex": "GPT",
  deepseek: "DeepSeek",
  google: "Gemini",
} as const;

export type Provider = keyof typeof FAMILIES;

export interface Snapshot {
  piAi: string;
  models: Record<Provider, Record<string, Record<string, unknown>>>;
}

export interface ModelChange {
  provider: Provider;
  id: string;
  name?: string;
  /** For a changed model, the catalog fields that differ. */
  fields?: string[];
}

export interface CatalogDiff {
  from: string;
  to: string;
  added: ModelChange[];
  removed: ModelChange[];
  changed: ModelChange[];
  /** "new models a, b; removed c", or "" when no model was added or removed. */
  headline: string;
  markdown: string;
}

const PROVIDERS = Object.keys(FAMILIES) as Provider[];

function installedPiAiVersion(): string {
  const url = new URL("../node_modules/@earendil-works/pi-ai/package.json", import.meta.url);
  return (JSON.parse(readFileSync(url, "utf8")) as { version: string }).version;
}

/** The models the gateway registers for each family, keyed by ID, as plain JSON. */
export function snapshot(): Snapshot {
  const models = {} as Snapshot["models"];
  for (const provider of PROVIDERS) {
    models[provider] = {};
    for (const m of getModels(provider)) {
      models[provider][m.id] = JSON.parse(JSON.stringify(m));
    }
  }
  return { piAi: installedPiAiVersion(), models };
}

function changedFields(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).sort();
}

export function diffSnapshots(before: Snapshot, after: Snapshot): CatalogDiff {
  const added: ModelChange[] = [];
  const removed: ModelChange[] = [];
  const changed: ModelChange[] = [];
  for (const provider of PROVIDERS) {
    const old = before.models[provider] ?? {};
    const now = after.models[provider] ?? {};
    for (const [id, m] of Object.entries(now)) {
      if (id in old) {
        const fields = changedFields(old[id], m);
        if (fields.length > 0) changed.push({ provider, id, fields });
      } else {
        added.push({ provider, id, name: m.name as string | undefined });
      }
    }
    for (const id of Object.keys(old)) {
      if (!(id in now)) removed.push({ provider, id });
    }
  }
  const diff = { from: before.piAi, to: after.piAi, added, removed, changed };
  return { ...diff, headline: headline(added, removed), markdown: summarize(diff) };
}

function headline(added: ModelChange[], removed: ModelChange[]): string {
  const ids = (changes: ModelChange[]) => changes.map((c) => c.id).join(", ");
  const parts: string[] = [];
  if (added.length > 0) parts.push(`new models ${ids(added)}`);
  if (removed.length > 0) parts.push(`removed ${ids(removed)}`);
  return parts.join("; ");
}

function line(c: ModelChange): string {
  let what = "";
  if (c.name) what = ` (${c.name})`;
  else if (c.fields) what = `: ${c.fields.join(", ")}`;
  return `- ${FAMILIES[c.provider]}: \`${c.id}\`${what}`;
}

function section(title: string, changes: ModelChange[]): string {
  return changes.length === 0 ? `${title}: none` : `${title}:\n${changes.map(line).join("\n")}`;
}

export function summarize(diff: Omit<CatalogDiff, "headline" | "markdown">): string {
  return [
    `pi-ai ${diff.from} → ${diff.to}, Claude, GPT, DeepSeek and Gemini models the gateway registers.`,
    section("New models", diff.added),
    section("Removed models", diff.removed),
    section("Changed catalog entries", diff.changed),
  ].join("\n\n");
}

function main(args: string[]): void {
  const [command, beforePath, afterPath] = args;
  if (command === "snapshot") {
    process.stdout.write(`${JSON.stringify(snapshot(), null, 2)}\n`);
    return;
  }
  if (command === "diff" && beforePath && afterPath) {
    const read = (p: string) => JSON.parse(readFileSync(p, "utf8")) as Snapshot;
    process.stdout.write(
      `${JSON.stringify(diffSnapshots(read(beforePath), read(afterPath)), null, 2)}\n`,
    );
    return;
  }
  process.stderr.write("usage: model-watch.ts snapshot | diff <before.json> <after.json>\n");
  process.exit(2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
