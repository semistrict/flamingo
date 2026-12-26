import { FLAMINGO_REACT_VERSION, REACT_VERSIONS } from "@flamingo/react/versions";
import tools from "../../tools/package.json" with { type: "json" };

/** What a site needs to be built, besides Vite and React. */
export interface SiteContents {
  isTypeScript: boolean;
  /** Whether it has documents in MDX. */
  hasDocuments: boolean;
  /** Whether each file of the site is a page. Their classes are Tailwind's then, too. */
  hasPages: boolean;
}

type Tool = keyof typeof tools.dependencies;

/** The versions that the CLI installs for the builds it does itself. */
const toolVersions = (...names: Tool[]) => Object.fromEntries(names.map((name) => [name, tools.dependencies[name]]));

/** `package.json`: what is installed, and the commands of every project with Vite. */
export function packageJson({ isTypeScript, hasDocuments, hasPages }: SiteContents): string {
  const manifest = {
    private: true,
    type: "module",
    scripts: { dev: "vite", build: isTypeScript ? "vite build && tsc --noEmit" : "vite build" },
    dependencies: { flamingo: `npm:@semistrict/flamingo-react@${FLAMINGO_REACT_VERSION}`, ...REACT_VERSIONS },
    devDependencies: sorted({
      ...toolVersions("@vitejs/plugin-react", "oxc-transform-react", "vite"),
      ...(hasPages ? toolVersions("@tailwindcss/vite", "@tanstack/router-generator", "@tanstack/router-plugin", "tailwindcss") : {}),
      ...(hasDocuments ? toolVersions("@mdx-js/rollup", "remark-frontmatter", "remark-gfm") : {}),
      ...(isTypeScript ? toolVersions("@types/react", "@types/react-dom", "typescript") : {}),
    }),
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

const sorted = (versions: Record<string, string>) => Object.fromEntries(Object.entries(versions).sort(([a], [b]) => (a < b ? -1 : 1)));
