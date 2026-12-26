/**
 * What `packages/react` offers, by specifier, and the module each is built from. `flamingo/react`
 * is on every page; each other one is loaded only by pages whose code imports it
 * (`SITE_PACKAGES` in `packages/core/src/site-app/site-packages.ts` lists them for the compiler).
 */
export const KIT_ENTRIES = {
  "flamingo/react": "src/index.ts",
  "flamingo/router": "src/router/index.ts",
  "flamingo/charts": "src/charts/index.ts",
  "flamingo/mdx": "src/mdx/index.ts",
  "flamingo/table": "src/table/index.ts",
  "flamingo/csv": "src/csv/index.ts",
  "flamingo/command": "src/command/index.tsx",
  "flamingo/combobox": "src/combobox/index.ts",
  "flamingo/calendar": "src/calendar/index.ts",
  "flamingo/editor": "src/editor/index.ts",
  "flamingo/sortable": "src/sortable/index.ts",
  "flamingo/3d": "src/3d/index.ts",
} as const satisfies Record<string, string>;

export type KitSpecifier = keyof typeof KIT_ENTRIES;
export const KIT_SPECIFIERS = Object.keys(KIT_ENTRIES) as KitSpecifier[];

/** What the types of every icon are bundled from. */
export const ICON_TYPES = { name: "flamingo-icon", source: "src/icons/icon.ts" } as const;

/** `flamingo/vite`, for the builds of ejected apps: only the npm package has it, since pages cannot import it. */
export const VITE_PLUGIN = { name: "flamingo-vite", source: "src/vite/index.ts" } as const;

/** `flamingo/tailwind.css`, for the same. */
export const TAILWIND = "tailwind.css";

/** `flamingo/types`: what is declared without an import, such as `BindingEnv`. */
export const AMBIENT_TYPES = "flamingo-types.d.ts";

/** `flamingo/charts` as the name of its files: `flamingo-charts`. */
export const entryName = (specifier: string) => specifier.replace(/^@/, "").replaceAll("/", "-");
