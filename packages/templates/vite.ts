import { fileURLToPath } from "node:url";
import { extractTemplates, type ExtractedTemplate } from "./extract.ts";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const CACHE_DIR = fileURLToPath(new URL("node_modules/.cache/extracted", import.meta.url));

const LIST = "virtual:flamingo-templates";
const PACK = `${LIST}/pack/`;
const BUILD = `${LIST}/build/`;

/**
 * A Vite plugin for a build that bundles the templates (`index.ts` imports `virtual:flamingo-templates`):
 * it extracts them from the commit being built (`./extract.ts`). `FLAMINGO_BUNDLE_TEMPLATES=false`
 * bundles none, for a build with no Git history at hand.
 */
export function templates(): {
  name: string;
  resolveId(id: string): string | undefined;
  load(id: string): Promise<string | undefined>;
} {
  let extracted: Promise<ExtractedTemplate[]> | undefined;
  const extract = () =>
    (extracted ??=
      process.env.FLAMINGO_BUNDLE_TEMPLATES === "false"
        ? Promise.resolve([])
        : extractTemplates({ repo: REPO, cacheDir: CACHE_DIR }));

  return {
    name: "flamingo:templates",
    resolveId: (id) => (id === LIST || id.startsWith(PACK) || id.startsWith(BUILD) ? `\0${id}` : undefined),
    async load(id) {
      if (id === `\0${LIST}`) {
        const entries = (await extract()).map(
          ({ name, title, description, commit }) =>
            `{ name: ${JSON.stringify(name)}, title: ${JSON.stringify(title)}, description: ${JSON.stringify(description)}, commit: ${JSON.stringify(commit)}, ` +
            `pack: () => import(${JSON.stringify(PACK + name)}), build: () => import(${JSON.stringify(BUILD + name)}) }`,
        );
        return `export const TEMPLATES = [\n  ${entries.join(",\n  ")}\n];\n`;
      }
      for (const template of await extract()) {
        if (id === `\0${PACK}${template.name}`) return `export default ${JSON.stringify(template.pack)};\n`;
        if (id === `\0${BUILD}${template.name}`) return `export default ${JSON.stringify(template.build)};\n`;
      }
      return undefined;
    },
  };
}
