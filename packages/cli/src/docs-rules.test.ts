import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compileRules, prepareRulesBundle } from "@flamingo/core";
import { parseCollectionPath, parseDocumentPath } from "@flamingo/protocol";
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
    expect(rulesBlocks.length).toBe(8);
  });

  it.each(rulesBlocks)("$label compiles", ({ source }) => {
    expect(compileRules(source).diagnostics).toEqual([]);
  });
});

describe("examples/agent-board template source", () => {
  const dir = new URL("../../../examples/agent-board/", import.meta.url).pathname;
  const seed = JSON.parse(readFileSync(join(dir, "seed.json"), "utf8")) as {
    indexes: unknown[];
    unindexedFields: unknown[];
    documents: Array<{ collection: string; id: string; data: Record<string, unknown> }>;
  };

  it("has rules and index settings that form a valid bundle", () => {
    const rules = readFileSync(join(dir, "flamingo.rules"), "utf8");
    const prepared = prepareRulesBundle({ rules, indexes: seed.indexes, unindexedFields: seed.unindexedFields });
    expect(prepared.ok ? [] : prepared.diagnostics).toEqual([]);
  });

  it("seeds documents at valid paths, without $identity values", () => {
    for (const doc of seed.documents) {
      parseCollectionPath(doc.collection);
      parseDocumentPath(`${doc.collection}/${doc.id}`);
      expect(JSON.stringify(doc.data)).not.toContain("$identity");
    }
    expect(seed.documents.map((d) => `${d.collection}/${d.id}`)).toEqual([
      "channels/dev",
      "channels/qa",
      "channels/ops",
      "channels/dev/threads/t_101",
      "channels/dev/threads/t_103",
      "channels/dev/threads/t_103/replies/r_1",
      "channels/qa/threads/t_102",
      "channels/ops/threads/t_104",
    ]);
  });
});

describe("embedded CLI docs", () => {
  it("stays in sync with apps/cloudflare/src/docs/*.md", () => {
    const embeddedPath = new URL("./docs/embedded.json", import.meta.url).pathname;
    expect(readFileSync(embeddedPath, "utf8")).toBe(buildEmbeddedDocsJson());
  });
});

