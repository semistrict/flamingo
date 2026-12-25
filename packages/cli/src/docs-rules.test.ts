import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compileRules, prepareRulesBundle } from "@flamingo/core";
import { parseCollectionPath, parseDocumentPath, parseJsonc } from "@flamingo/protocol";
import { buildEmbeddedDocsJson } from "../scripts/sync-docs.ts";

/** Every ```rules block in the developer docs and the user guides must compile. */
const DOC_DIRS = ["../../../docs", "../../../apps/cloudflare/src/docs"].map((rel) =>
  new URL(rel, import.meta.url).pathname,
);

const rulesBlocks = DOC_DIRS.flatMap((dir) =>
  readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .flatMap((name) => {
      const text = readFileSync(join(dir, name), "utf8");
      return [...text.matchAll(/```rules\n([\s\S]*?)```/g)].map((m, i) => ({
        label: `${name} #${i + 1}`,
        source: m[1]!,
      }));
    }),
);

describe("documented rules", () => {
  it("finds the documented rulesets", () => {
    expect(rulesBlocks.length).toBe(10);
  });

  it.each(rulesBlocks)("$label compiles", ({ source }) => {
    expect(compileRules(source).diagnostics).toEqual([]);
  });
});

describe("templates/agent-board template source", () => {
  const dir = new URL("../../../templates/agent-board/", import.meta.url).pathname;
  const seed = parseJsonc(readFileSync(join(dir, "seed.jsonc"), "utf8")) as {
    documents: Array<{ collection: string; id: string; data: Record<string, unknown> }>;
  };

  it("has rules that form a valid bundle", () => {
    const rules = readFileSync(join(dir, "flamingo.rules"), "utf8");
    const prepared = prepareRulesBundle({ rules, indexes: [] });
    expect(prepared.ok ? [] : prepared.diagnostics).toEqual([]);
  });

  it("seeds documents at valid paths, without $identity values", () => {
    for (const doc of seed.documents) {
      parseCollectionPath(doc.collection);
      parseDocumentPath(`${doc.collection}/${doc.id}`);
      expect(JSON.stringify(doc.data)).not.toContain("$identity");
    }
  });

  it("seeds no reply or task without what it belongs to, and no task that waits for one that is not there", () => {
    const paths = new Set(seed.documents.map((doc) => `${doc.collection}/${doc.id}`));
    expect(paths.size).toBe(seed.documents.length);
    for (const { collection, data } of seed.documents) {
      const parent = collection.split("/").slice(0, -1).join("/");
      if (parent) expect(paths).toContain(parent);
      for (const { $ref } of (data.dependsOn as { $ref: string }[] | undefined) ?? []) expect(paths).toContain($ref);
    }
  });
});

describe("embedded CLI docs", () => {
  it("stays in sync with apps/cloudflare/src/docs/*.md", () => {
    const embeddedPath = new URL("./docs/embedded.json", import.meta.url).pathname;
    expect(readFileSync(embeddedPath, "utf8")).toBe(buildEmbeddedDocsJson());
  });
});

