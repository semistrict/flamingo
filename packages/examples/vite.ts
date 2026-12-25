import { fileURLToPath } from "node:url";
import { extractExamples, type ExtractedExample } from "./extract.ts";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const CACHE_DIR = fileURLToPath(new URL("node_modules/.cache/extracted", import.meta.url));

const LIST = "virtual:flamingo-examples";
const PACK = `${LIST}/pack/`;

/**
 * A Vite plugin for a build that bundles the examples (`index.ts` imports `virtual:flamingo-examples`):
 * it extracts them from the commit being built (`./extract.ts`). `FLAMINGO_BUNDLE_EXAMPLES=false`
 * bundles none, for a build with no Git history at hand.
 */
export function examples(): {
  name: string;
  resolveId(id: string): string | undefined;
  load(id: string): Promise<string | undefined>;
} {
  let extracted: Promise<ExtractedExample[]> | undefined;
  const extract = () =>
    (extracted ??=
      process.env.FLAMINGO_BUNDLE_EXAMPLES === "false"
        ? Promise.resolve([])
        : extractExamples({ repo: REPO, cacheDir: CACHE_DIR }));

  return {
    name: "flamingo:examples",
    resolveId: (id) => (id === LIST || id.startsWith(PACK) ? `\0${id}` : undefined),
    async load(id) {
      if (id === `\0${LIST}`) {
        const entries = (await extract()).map(
          ({ name, title, commit }) =>
            `{ name: ${JSON.stringify(name)}, title: ${JSON.stringify(title)}, commit: ${JSON.stringify(commit)}, ` +
            `pack: () => import(${JSON.stringify(PACK + name)}) }`,
        );
        return `export const EXAMPLES = [\n  ${entries.join(",\n  ")}\n];\n`;
      }
      if (id.startsWith(`\0${PACK}`)) {
        const example = (await extract()).find(({ name }) => id === `\0${PACK}${name}`);
        return example && `export default ${JSON.stringify(example.pack)};\n`;
      }
      return undefined;
    },
  };
}
