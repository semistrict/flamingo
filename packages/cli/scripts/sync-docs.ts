/**
 * Syncs all Flamingo user/agent guides from `apps/cloudflare/src/docs/*.md` into
 * `packages/cli/src/docs/embedded.json` so the `flamingo` CLI
 * carries every guide offline with zero runtime filesystem or network dependency. The file is not
 * committed: this package's `build`, `typecheck` and `test` write it first.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// Just the list (`@flamingo/protocol/docs`), not the whole package: this script runs under plain Node.
import { DOCS, type DocInfo } from "@flamingo/protocol/docs";

export interface EmbeddedDocEntry extends DocInfo {
  markdown: string;
}

const cliRoot = fileURLToPath(new URL("..", import.meta.url));
const docsSourceDir = join(cliRoot, "..", "..", "apps", "cloudflare", "src", "docs");
const outputPath = join(cliRoot, "src", "docs", "embedded.json");

function buildEmbeddedDocsJson(): string {
  const entries: EmbeddedDocEntry[] = DOCS.map((doc) => ({
    ...doc,
    markdown: readFileSync(join(docsSourceDir, `${doc.slug}.md`), "utf8"),
  }));
  return `${JSON.stringify(entries, null, 2)}\n`;
}

export function syncEmbeddedDocs(): void {
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, buildEmbeddedDocsJson(), "utf8");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  syncEmbeddedDocs();
  console.log(`Synced ${DOCS.length} guides to ${outputPath}`);
}
