import { z } from "zod";
import { UNSAFE_CSS_VALUE_RE } from "./embed.ts";

export type ThemeAppearance = "dark" | "light" | "system";
export type SiteThemeMode = "inherit" | "flamingo" | "none";

export const MAX_ORG_THEME_CUSTOM_CSS_BYTES = 64 * 1024;
export const MAX_ORG_THEME_GUIDELINES_CHARS = 4_000;
export const MAX_ORG_THEME_GOOGLE_FONTS = 6;

/** CSS variable names injected onto `:root` for every hosted site. */
export const THEME_COLOR_TOKENS = {
  background: "--background",
  foreground: "--foreground",
  card: "--card",
  cardForeground: "--card-foreground",
  popover: "--popover",
  popoverForeground: "--popover-foreground",
  primary: "--primary",
  primaryForeground: "--primary-foreground",
  secondary: "--secondary",
  secondaryForeground: "--secondary-foreground",
  muted: "--muted",
  mutedForeground: "--muted-foreground",
  accent: "--accent",
  accentForeground: "--accent-foreground",
  destructive: "--destructive",
  destructiveForeground: "--destructive-foreground",
  warning: "--warning",
  warningForeground: "--warning-foreground",
  success: "--success",
  successForeground: "--success-foreground",
  info: "--info",
  infoForeground: "--info-foreground",
  accentSurface: "--accent-surface",
  accentSurfaceForeground: "--accent-surface-foreground",
  warningSurface: "--warning-surface",
  warningSurfaceForeground: "--warning-surface-foreground",
  destructiveSurface: "--destructive-surface",
  destructiveSurfaceForeground: "--destructive-surface-foreground",
  infoSurface: "--info-surface",
  infoSurfaceForeground: "--info-surface-foreground",
  successSurface: "--success-surface",
  successSurfaceForeground: "--success-surface-foreground",
  border: "--border",
  input: "--input",
  ring: "--ring",
  codeBackground: "--code-background",
  codeForeground: "--code-foreground",
  chart1: "--chart-1",
  chart2: "--chart-2",
  chart3: "--chart-3",
  chart4: "--chart-4",
  chart5: "--chart-5",
  chart6: "--chart-6",
} as const;

export type ThemeColorKey = keyof typeof THEME_COLOR_TOKENS;
export type ThemeColorOverrides = Partial<Record<ThemeColorKey, string>>;

// Derived colors follow org overrides in both appearances.
const SURFACE_COLORS = {
  accentSurface: "var(--accent)",
  accentSurfaceForeground: "var(--accent-foreground)",
  warningSurface: "color-mix(in oklab, var(--warning) 13%, var(--background))",
  warningSurfaceForeground: "var(--foreground)",
  destructiveSurface: "color-mix(in oklab, var(--destructive) 13%, var(--background))",
  destructiveSurfaceForeground: "var(--foreground)",
  infoSurface: "color-mix(in oklab, var(--info) 13%, var(--background))",
  infoSurfaceForeground: "var(--foreground)",
  successSurface: "color-mix(in oklab, var(--success) 13%, var(--background))",
  successSurfaceForeground: "var(--foreground)",
};

/** Native Flamingo dark palette (matches Flamingo Console `styles.css`). */
export const FLAMINGO_DEFAULT_DARK_COLORS: Readonly<Record<ThemeColorKey, string>> = {
  ...SURFACE_COLORS,
  background: "oklch(0.145 0.014 264)",
  foreground: "oklch(0.955 0.008 264)",
  card: "oklch(0.185 0.018 264)",
  cardForeground: "oklch(0.955 0.008 264)",
  popover: "oklch(0.195 0.02 264)",
  popoverForeground: "oklch(0.955 0.008 264)",
  primary: "oklch(0.69 0.21 355)",
  primaryForeground: "oklch(0.99 0.005 355)",
  secondary: "oklch(0.24 0.022 264)",
  secondaryForeground: "oklch(0.92 0.01 264)",
  muted: "oklch(0.22 0.018 264)",
  mutedForeground: "oklch(0.68 0.024 264)",
  accent: "oklch(0.26 0.026 264)",
  accentForeground: "oklch(0.96 0.008 264)",
  destructive: "oklch(0.64 0.21 18)",
  destructiveForeground: "oklch(0.99 0.005 18)",
  warning: "oklch(0.77 0.16 70)",
  warningForeground: "oklch(0.18 0.02 70)",
  success: "oklch(0.72 0.17 155)",
  successForeground: "oklch(0.16 0.02 155)",
  info: "oklch(0.68 0.16 250)",
  infoForeground: "oklch(0.99 0.005 250)",
  border: "oklch(0.29 0.024 264)",
  input: "oklch(0.27 0.022 264)",
  ring: "oklch(0.69 0.21 355)",
  codeBackground: "oklch(0.205 0.018 264)",
  codeForeground: "oklch(0.92 0.01 264)",
  chart1: "oklch(0.69 0.21 355)",
  chart2: "oklch(0.74 0.14 195)",
  chart3: "oklch(0.8 0.16 80)",
  chart4: "oklch(0.72 0.17 295)",
  chart5: "oklch(0.74 0.16 155)",
  chart6: "oklch(0.72 0.15 245)",
};

/** Native Flamingo light palette (for `appearance: "light"` or `system` light mode). */
export const FLAMINGO_DEFAULT_LIGHT_COLORS: Readonly<Record<ThemeColorKey, string>> = {
  ...SURFACE_COLORS,
  background: "oklch(0.985 0.004 264)",
  foreground: "oklch(0.18 0.02 264)",
  card: "oklch(1 0 0)",
  cardForeground: "oklch(0.18 0.02 264)",
  popover: "oklch(1 0 0)",
  popoverForeground: "oklch(0.18 0.02 264)",
  primary: "oklch(0.58 0.22 355)",
  primaryForeground: "oklch(0.99 0.005 355)",
  secondary: "oklch(0.945 0.008 264)",
  secondaryForeground: "oklch(0.24 0.02 264)",
  muted: "oklch(0.955 0.006 264)",
  mutedForeground: "oklch(0.47 0.022 264)",
  accent: "oklch(0.935 0.012 355)",
  accentForeground: "oklch(0.24 0.02 264)",
  destructive: "oklch(0.56 0.22 22)",
  destructiveForeground: "oklch(0.99 0.005 22)",
  warning: "oklch(0.62 0.16 65)",
  warningForeground: "oklch(0.99 0.005 65)",
  success: "oklch(0.54 0.16 155)",
  successForeground: "oklch(0.99 0.005 155)",
  info: "oklch(0.54 0.18 250)",
  infoForeground: "oklch(0.99 0.005 250)",
  border: "oklch(0.895 0.01 264)",
  input: "oklch(0.88 0.012 264)",
  ring: "oklch(0.58 0.22 355)",
  codeBackground: "oklch(0.945 0.008 264)",
  codeForeground: "oklch(0.22 0.02 264)",
  chart1: "oklch(0.58 0.22 355)",
  chart2: "oklch(0.56 0.14 195)",
  chart3: "oklch(0.64 0.16 70)",
  chart4: "oklch(0.56 0.18 295)",
  chart5: "oklch(0.54 0.16 155)",
  chart6: "oklch(0.54 0.17 245)",
};

export const FLAMINGO_DEFAULT_FONTS = {
  sans: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  mono: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, Consolas, monospace',
} as const;

export const FLAMINGO_DEFAULT_RADIUS = "0.625rem";

/** What hosted pages are made of, in the theme's looks: components in React, classes in plain HTML. */
export interface FlamingoUiKitInfo {
  /** What a page in `pages/` imports the components and hooks from. */
  react: string;
  components: readonly string[];
  /** What else the page may import, and what for. It loads only those it does import. */
  packages: Readonly<Record<string, string>>;
  /** The stylesheet with the `classes`, which a static HTML page links. */
  css: string;
  classes: {
    layout: readonly string[];
    controls: readonly string[];
    display: readonly string[];
  };
}

export const FLAMINGO_UI_KIT: FlamingoUiKitInfo = {
  react: "flamingo/react",
  components: [
    "Page", "PageHeader", "Sidebar", "Stack", "Row", "Card", "Table", "Tabs",
    "Button", "Field", "Input", "Textarea", "Select", "Switch", "Checkbox",
    "Dialog", "Sheet", "DropdownMenu", "Popover", "Tooltip", "toast", "confirm",
    "User", "WhoIsHere", "Comment", "CommentForm",
    "Alert", "LiveStatus", "ConnectApi", "Badge", "Stat", "Empty", "Skeleton", "Kbd", "RelativeTime",
    "Markdown", "Code", "Diagram",
  ],
  packages: {
    "flamingo/router": "Pages and links: TanStack Router. Each file in pages/ is a page (index.tsx, tasks.$id.tsx) that exports its Route, made with createFileRoute; Link and useNavigate go between them, and Route.useParams() reads what is in the address. Pages that share a layout have it in __root.tsx, with createRootRoute and Outlet.",
    "flamingo/charts": "Charts: Chart (bar, line, area, donut), Sparkline, and Plot for any other. Do not draw charts yourself.",
    "flamingo/table": "DataTable: many records to sort, search, filter, select, page through and export. Table of flamingo/react is for a few plain rows.",
    "flamingo/csv": "parseCsv(text) and toCsv(rows): do not split or join lines yourself.",
    "flamingo/command": "A command palette (mod+k): CommandDialog, CommandInput, CommandList, CommandItem, … as in shadcn/ui.",
    "flamingo/combobox": "A choice among many, found by typing, one or several: Combobox, ComboboxInput, ComboboxItem, … as in shadcn/ui. UserPicker chooses people of the organization.",
    "flamingo/calendar": "DatePicker for a day in a form (a text such as 2026-03-05), and Calendar for a month in the page, or a range.",
    "flamingo/editor": "Editor: a field for text with headings, lists, tasks and links, as people see it. Its value is Markdown, which Markdown shows. For plain text, use Textarea.",
    "flamingo/sortable": "Board (cards in columns) and SortableList, dragged into order by mouse, finger or keyboard, and rankBetween() for the field that keeps the order.",
    "flamingo/3d": "Scene and Model: a .glb file, or shapes of your own (React Three Fiber's elements), to turn and click on. three.js itself is in it as THREE.",
    "flamingo/mdx": "How documents look: write a guide, report or article as guide.mdx (Markdown with components in it), and import it in a page. You do not import this yourself.",
    "flamingo/icons/<name>": "One icon, by its name on lucide.dev/icons: import Rocket from 'flamingo/icons/rocket'.",
  },
  css: "/__flamingo/ui.css",
  classes: {
    layout: [
      ".fl-page",
      ".fl-stack",
      ".fl-row",
      ".fl-grid",
      ".fl-card",
      ".fl-card-header",
      ".fl-card-body",
      ".fl-card-footer",
      ".fl-kpi",
      ".fl-empty",
      ".fl-page-header",
      ".fl-page-title",
      ".fl-page-description",
      ".fl-page-action",
    ],
    controls: [
      ".fl-btn",
      ".fl-btn-primary",
      ".fl-btn-secondary",
      ".fl-btn-ghost",
      ".fl-btn-destructive",
      ".fl-btn-sm",
      ".fl-btn-icon",
      ".fl-input",
      ".fl-textarea",
      ".fl-label",
      ".fl-field",
    ],
    display: [
      ".fl-muted",
      ".fl-alert",
      ".fl-badge",
      ".fl-badge-primary",
      ".fl-badge-success",
      ".fl-badge-warning",
      ".fl-badge-info",
      ".fl-badge-destructive",
      ".fl-table",
      ".fl-table-wrap",
      ".fl-divider",
      ".fl-kbd",
      ".fl-skeleton",
    ],
  },
};

/** Colleagues are in every app, and are easily made up as names. */
const SITE_PEOPLE_HINT =
  "Store a person (assignee, reviewer, author) as `{ $user: id }` or `{ $user: 'caller' }`, never as a name or an email address: `<UserPicker value={…} onValueChange={…} />` of `flamingo/combobox` gives that from the organization's people, and `<User of={…} />` of `flamingo/react` shows it. `<Comment>` and `<CommentForm>` are for comments, `<WhoIsHere />` for who else has the page open.";

/** What agents would otherwise draw by hand, or look for in npm. */
const SITE_PACKAGES_HINT =
  "Each file in `pages/` is a page: `index.tsx` is `/`, and `tasks.$id.tsx` is `/tasks/42`. Each exports a `Route` of `flamingo/router`, which is TanStack Router (`createFileRoute(\"/tasks/$id\")({ component: Task })`); nothing has to be registered or generated. Only pages that share something, such as a sidebar, need a `__root.tsx`. Charts come from `flamingo/charts` (`<Chart type=\"line\" data={rows} x=\"month\" y=\"total\" aria-label=\"…\" />`), and icons from `flamingo/icons/<name>`, named as on lucide.dev/icons: do not draw them yourself. `flamingo/table` has a `DataTable` for records to sort, search, filter and export; `flamingo/csv` reads and writes CSV; `flamingo/command` is a command palette, `flamingo/combobox` a choice found by typing, and `flamingo/calendar` a `DatePicker` and a `Calendar`. `flamingo/editor` has an `Editor` for text that people format, stored as Markdown. `flamingo/sortable` has a `Board` (cards in columns) and a `SortableList` that people drag into order. `flamingo/3d` shows 3D models and scenes (`<Scene aria-label=\"…\"><Model src={chair} /></Scene>`). A guide, a report or another long text is a document in MDX, Markdown with your components in it: `guide.mdx` beside `pages/`, which a page imports. A page loads only the packages it imports.";

/** What agents would otherwise write a stylesheet for. */
const SITE_TAILWIND_HINT =
  "For layout and looks of your own, use Tailwind's utilities, which work without any setup, with the theme's colors (`bg-card`, `text-muted-foreground`, `bg-primary`): write no stylesheet. `animate-rise` (with `stagger` in a list), `animate-pop` and `animate-fade` are for what appears: use them sparingly.";

export const SITE_AUTHORING_HINT =
  "Before writing hosted pages, run `flamingo org inspect theme` or call `org_inspect({ section: 'theme' })`. Write pages in React and TypeScript as `pages/index.tsx` and so on, with what they are made of in `components/` and `lib/` (`import { TaskRow } from \"@/components/task-row\"`): there is no package.json, nothing to install and no build to set up, and `flamingo/react` has hooks for live data (`useLive`, `useAction`) and components in the org's theme (`Page`, `Card`, `Button`, `Input`, `Select`, `Dialog`, `DropdownMenu`, `Tabs`, `Table`, `Markdown`, `Code`, `Diagram`, `toast()`, `confirm()`), with the parts and props of shadcn/ui's Base UI components, which you should prefer over raw `<select>`, `window.confirm()`, or hand-rolled CSS; `docs_get` or `flamingo docs` with `react` describes them. " +
  SITE_TAILWIND_HINT +
  " " +
  SITE_PEOPLE_HINT +
  " " +
  SITE_PACKAGES_HINT +
  " A static `index.html` can use the `fl-` classes of `/__flamingo/ui.css` instead. Follow the org guidelines, inherit the page background, text and fonts, keep outer wrappers transparent, and use injected CSS variables such as var(--card), var(--foreground), and var(--primary). Look at the page with `flamingo dev` (or `flamingo dev preview` for a screenshot) before you deploy it, then commit it with its `flamingo.jsonc` and `flamingo.rules` and run `flamingo deploy`, which builds the site, pushes the commit and puts both live.";

/** Concise guide surfaced to agents via MCP instructions, docs, and `org_inspect({ section: 'theme' })`. */
export const SITE_THEME_GUIDE = [
  "Git-deployed hosted sites automatically receive Flamingo's (or the org's) theme CSS variables on `:root`, any org `customCss`, and a base sheet setting page background, text, font, and focus ring.",
  "Write pages in React and TypeScript, each a file in `pages/`, with no package.json and no build to set up, and use the components of `flamingo/react` (`Page`, `PageHeader`, `Sidebar`, `Stack`, `Row`, `Card`, `Table`, `Tabs`, `Button`, `Field`, `Input`, `Textarea`, `Select`, `Switch`, `Checkbox`, `Dialog`, `DropdownMenu`, `Popover`, `Tooltip`, `Alert`, `LiveStatus`, `ConnectApi`, `Badge`, `Stat`, `Empty`, `Skeleton`, `Markdown`, `Code`, `Diagram`, `toast()`, `confirm()`; their parts and props are those of shadcn/ui's Base UI components: `CardHeader`, `DialogContent`, `onValueChange`, `render`) instead of native `<select>` menus, `window.confirm()`, or hundreds of lines of hand-rolled CSS. A static HTML page links `/__flamingo/ui.css` and uses its classes (`.fl-page`, `.fl-stack`, `.fl-row`, `.fl-card`, `.fl-kpi`, `.fl-empty`, `.fl-alert`, `.fl-muted`, `.fl-btn`, `.fl-input`, `.fl-badge`, `.fl-table`).",
  SITE_TAILWIND_HINT,
  SITE_PEOPLE_HINT,
  SITE_PACKAGES_HINT,
  "Leave `html`, `body`, and outer page wrappers with a transparent/unset background — no page background color and no unnecessary outer card or border wrapping the whole page — so pages blend seamlessly with the org's theme and custom styles (gradients, patterns, textures, light/dark modes).",
  "Use fluid responsive widths across desktop and mobile (~390px). Style inner boxes that need their own surface with semantic tokens (`var(--card)`, `var(--muted)`, `var(--popover)`), `1px solid var(--border)`, `16px` padding, and `var(--radius)` corners.",
  "Give charts and diagrams fixed pixel heights and let content set the document height; avoid `vh` units or `height: 100%` on `html` or `body` (they clip scrolled content or distort full-page previews and mobile layouts).",
  "Use theme CSS variables on `:root` instead of fixed colors:",
  "--background, --foreground, --card, --popover, --primary, --secondary, --muted, --accent, --destructive, --warning, --success, --info, --code-background",
  "(each has a matching -foreground), --border, --input, --ring, --chart-1 to --chart-6, --radius, --font-sans, --font-mono.",
  "For tinted panels use --accent-surface, --warning-surface, --destructive-surface, --info-surface or --success-surface with their matching -foreground.",
  "A page may also be shown as a narrow side panel of another app, which then sets light/dark and the variables: rely on them, lay out for 320 to 480 px, and see 'Side Panels' in the hosted-sites guide for `site.host` and WebMCP tools (`document.modelContext.registerTool`).",
  "Call `org_inspect({ section: 'theme' })` before building pages to check the org's appearance, custom overrides, and guidelines. Set `site.theme: 'none'` (or a per-route `theme: 'none'`) in `flamingo.jsonc` only for fully bespoke pages.",
].join(" ");

const SAFE_RADIUS_RE = /^(?:0|(?:0?\.[0-9]+|[0-9]+(?:\.[0-9]+)?)(?:px|rem|em|%))$/;
const GOOGLE_FONT_SPEC_RE = /^[A-Za-z0-9 +:@;,._-]{1,120}$/;
const CssColorSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((v) => !UNSAFE_CSS_VALUE_RE.test(v), "Invalid CSS color value.");

const CssFontFamilySchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((v) => !UNSAFE_CSS_VALUE_RE.test(v), "Invalid CSS font-family value.");

const GoogleFontSpecSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(
    (v) => GOOGLE_FONT_SPEC_RE.test(v) && !v.includes(".."),
    "Invalid Google Font spec (use e.g. 'Plus Jakarta Sans:wght@400;600;700').",
  );

const ThemeColorOverridesSchema = z
  .object(
    Object.fromEntries(
      (Object.keys(THEME_COLOR_TOKENS) as ThemeColorKey[]).map((key) => [key, CssColorSchema.optional()]),
    ) as Record<ThemeColorKey, z.ZodOptional<typeof CssColorSchema>>,
  )
  .strict();

export const OrgThemeFontsSchema = z
  .object({
    sans: CssFontFamilySchema.optional(),
    mono: CssFontFamilySchema.optional(),
    googleFonts: z.array(GoogleFontSpecSchema).max(MAX_ORG_THEME_GOOGLE_FONTS).optional(),
  })
  .strict();

const CustomCssSchema = z
  .string()
  .max(MAX_ORG_THEME_CUSTOM_CSS_BYTES, `customCss must be at most ${MAX_ORG_THEME_CUSTOM_CSS_BYTES} bytes.`)
  .refine((v) => !/<\/style/i.test(v), "customCss cannot contain '</style'.")
  .refine(
    (v) => !/@import\b/i.test(v),
    "customCss cannot use @import; load Google Fonts via fonts.googleFonts instead.",
  )
  .refine(
    (v) => !/url\s*\(\s*['"]?\s*(?:https?:|\/\/)/i.test(v),
    "customCss cannot reference external URLs; sandboxed pages have no external network access.",
  );

export const OrgThemeInputSchema = z
  .object({
    appearance: z.enum(["dark", "light", "system"]).optional(),
    colors: ThemeColorOverridesSchema.optional(),
    darkColors: ThemeColorOverridesSchema.optional(),
    lightColors: ThemeColorOverridesSchema.optional(),
    fonts: OrgThemeFontsSchema.optional(),
    radius: z
      .string()
      .trim()
      .max(32)
      .refine((v) => SAFE_RADIUS_RE.test(v), "radius must be a CSS length such as '0.625rem', '8px', or '0'.")
      .optional(),
    customCss: CustomCssSchema.optional(),
    guidelines: z.string().trim().max(MAX_ORG_THEME_GUIDELINES_CHARS).optional(),
  })
  .strict();

export type OrgThemeInput = z.infer<typeof OrgThemeInputSchema>;

/** Stored org theme record inside `OrgDO`. */
export interface OrgThemeRecord {
  theme: OrgThemeInput;
  version: number;
  updatedAt: string;
  updatedBy: string | null;
}

/** Effective theme returned by `org_theme_get` and the Console API. */
export interface ResolvedOrgTheme {
  customized: boolean;
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
  appearance: ThemeAppearance;
  config: OrgThemeInput | null;
  variables: {
    dark: Record<string, string>;
    light: Record<string, string>;
  };
  fontsUrl: string | null;
  guidelines: string | null;
  guide: string;
  uiKit: FlamingoUiKitInfo;
}

function buildVariables(
  baseColors: Readonly<Record<ThemeColorKey, string>>,
  overrides: ThemeColorOverrides | undefined,
  modeOverrides: ThemeColorOverrides | undefined,
  theme: OrgThemeInput | null,
): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [key, cssName] of Object.entries(THEME_COLOR_TOKENS) as Array<[ThemeColorKey, string]>) {
    vars[cssName] = modeOverrides?.[key] ?? overrides?.[key] ?? baseColors[key];
  }
  // If an org customizes `primary` without customizing `ring` or `chart1`, harmonize them automatically.
  const customPrimary = modeOverrides?.primary ?? overrides?.primary;
  if (customPrimary) {
    if (!(modeOverrides?.ring ?? overrides?.ring)) vars["--ring"] = customPrimary;
    if (!(modeOverrides?.chart1 ?? overrides?.chart1)) vars["--chart-1"] = customPrimary;
  }
  vars["--radius"] = theme?.radius ?? FLAMINGO_DEFAULT_RADIUS;
  vars["--font-sans"] = theme?.fonts?.sans ?? FLAMINGO_DEFAULT_FONTS.sans;
  vars["--font-mono"] = theme?.fonts?.mono ?? FLAMINGO_DEFAULT_FONTS.mono;
  return vars;
}

/** Build `/fonts/css2?family=...&display=swap` for configured Google Fonts, or `null` when none are set. */
export function googleFontsUrlForTheme(theme: OrgThemeInput | null): string | null {
  const families = theme?.fonts?.googleFonts?.filter((f) => f.trim().length > 0) ?? [];
  if (families.length === 0) return null;
  const query = families.map((family) => `family=${encodeURIComponent(family).replaceAll("%3A", ":").replaceAll("%3B", ";").replaceAll("%40", "@").replaceAll("%2C", ",").replaceAll("%20", "+")}`).join("&");
  return `/fonts/css2?${query}&display=swap`;
}

/** Resolve an optional `OrgThemeRecord` against Flamingo's built-in defaults. */
export function resolveOrgTheme(record: OrgThemeRecord | null): ResolvedOrgTheme {
  const config = record?.theme ?? null;
  const appearance: ThemeAppearance = config?.appearance ?? "system";
  return {
    customized: record !== null,
    version: record?.version ?? 0,
    updatedAt: record?.updatedAt ?? null,
    updatedBy: record?.updatedBy ?? null,
    appearance,
    config,
    variables: {
      dark: buildVariables(FLAMINGO_DEFAULT_DARK_COLORS, config?.colors, config?.darkColors, config),
      light: buildVariables(FLAMINGO_DEFAULT_LIGHT_COLORS, config?.colors, config?.lightColors, config),
    },
    fontsUrl: googleFontsUrlForTheme(config),
    guidelines: config?.guidelines?.trim() ? config.guidelines.trim() : null,
    guide: SITE_THEME_GUIDE,
    uiKit: FLAMINGO_UI_KIT,
  };
}

/** Minimal zero-specificity base CSS applied before a page's own styles, matching T3 Code's lightweight approach. */
export const SITE_THEME_BASE_CSS =
  ":where(html){box-sizing:border-box;background:var(--background);color:var(--foreground);font-family:var(--font-sans);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%}" +
  // Shown inside another app (`embed.ts`): the app's own surface shows through.
  ":where(html[data-flamingo-embed]){background:transparent}" +
  ":where(*,*::before,*::after){box-sizing:inherit}" +
  ":where(body){margin:0;background:transparent;color:var(--foreground)}" +
  ":where(code,kbd,pre,samp){font-family:var(--font-mono)}" +
  ":where(:focus-visible){outline:2px solid var(--ring);outline-offset:2px}";

function formatRootRule(
  colorScheme: "dark" | "light" | null,
  variables: Record<string, string>,
  selector = ":root",
): string {
  const decls = Object.entries(variables)
    .map(([k, v]) => `${k}:${v};`)
    .join("");
  const scheme = colorScheme ? `color-scheme:${colorScheme};` : "";
  return `${selector}{${scheme}${decls}}`;
}

function buildExplicitColorOverrides(overrides: ThemeColorOverrides | undefined): Record<string, string> {
  if (!overrides) return {};
  const vars: Record<string, string> = {};
  for (const [key, cssName] of Object.entries(THEME_COLOR_TOKENS) as Array<[ThemeColorKey, string]>) {
    const val = overrides[key];
    if (val !== undefined) vars[cssName] = val;
  }
  if (overrides.primary) {
    if (!overrides.ring) vars["--ring"] = overrides.primary;
    if (!overrides.chart1) vars["--chart-1"] = overrides.primary;
  }
  return vars;
}

function renderThemeVariablesCss(resolved: ResolvedOrgTheme, theme: OrgThemeInput | null): string {
  const defaultDark = buildVariables(FLAMINGO_DEFAULT_DARK_COLORS, undefined, undefined, null);
  const defaultLight = buildVariables(FLAMINGO_DEFAULT_LIGHT_COLORS, undefined, undefined, null);
  // Base Flamingo defaults use zero-specificity `:where(...)` selectors so that an org's
  // `customCss` (`:root { --primary: ... }`) always wins — even when the shell sets
  // `data-flamingo-appearance="dark"|"light"` on `<html>`.
  let css: string;
  if (resolved.appearance === "light") {
    css = formatRootRule("light", defaultLight, ":where(:root)");
  } else if (resolved.appearance === "dark") {
    css = formatRootRule("dark", defaultDark, ":where(:root)");
  } else {
    css =
      formatRootRule("dark", defaultDark, ":where(:root)") +
      `@media (prefers-color-scheme: light){${formatRootRule("light", defaultLight, ':where(:root:not([data-flamingo-appearance="dark"]))')}}` +
      formatRootRule("light", defaultLight, ':where(:root[data-flamingo-appearance="light"])') +
      formatRootRule("dark", defaultDark, ':where(:root[data-flamingo-appearance="dark"])');
  }

  if (!theme) return css;

  const shared: Record<string, string> = buildExplicitColorOverrides(theme.colors);
  if (theme.radius) shared["--radius"] = theme.radius;
  if (theme.fonts?.sans) shared["--font-sans"] = theme.fonts.sans;
  if (theme.fonts?.mono) shared["--font-mono"] = theme.fonts.mono;
  const darkOnly = buildExplicitColorOverrides(theme.darkColors);
  const lightOnly = buildExplicitColorOverrides(theme.lightColors);

  if (resolved.appearance === "light") {
    const merged = { ...shared, ...lightOnly };
    if (Object.keys(merged).length > 0) css += formatRootRule(null, merged, ":root");
  } else if (resolved.appearance === "dark") {
    const merged = { ...shared, ...darkOnly };
    if (Object.keys(merged).length > 0) css += formatRootRule(null, merged, ":root");
  } else {
    if (Object.keys(shared).length > 0) css += formatRootRule(null, shared, ":root");
    if (Object.keys(darkOnly).length > 0) {
      css += formatRootRule(null, darkOnly, ":root");
      css += formatRootRule(null, darkOnly, ':root[data-flamingo-appearance="dark"]');
    }
    if (Object.keys(lightOnly).length > 0) {
      css += `@media (prefers-color-scheme: light){${formatRootRule(null, lightOnly, ':root:not([data-flamingo-appearance="dark"])')}}`;
      css += formatRootRule(null, lightOnly, ':root[data-flamingo-appearance="light"]');
    }
  }
  return css;
}

const SAFE_CUSTOM_PROP_RE = /^--[A-Za-z0-9_-]{1,64}$/;

/**
 * Extract only safe `--*` custom property declarations from top-level `:root` blocks in `customCss`
 * so the authenticated outer shell chrome inherits token-only `customCss` themes without ever
 * running arbitrary page CSS rules in the shell.
 */
function extractSafeRootCustomPropsFromCss(customCss: string | undefined): Record<string, string> {
  if (!customCss) return {};
  const stripped = customCss.replace(/\/\*[\s\S]*?\*\//g, "");
  const vars: Record<string, string> = {};
  const blockRe = /(?:^|[}\s]):root\s*\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(stripped)) !== null) {
    const body = match[1] ?? "";
    for (const part of body.split(";")) {
      const colon = part.indexOf(":");
      if (colon <= 0) continue;
      const name = part.slice(0, colon).trim();
      const val = part.slice(colon + 1).trim();
      if (!SAFE_CUSTOM_PROP_RE.test(name)) continue;
      if (!val || val.length > 200 || UNSAFE_CSS_VALUE_RE.test(val)) continue;
      vars[name] = val;
    }
  }
  return vars;
}

/** Neutralize any accidental `</style` sequence before embedding CSS inside a `<style>` element. */
function safeInlineStyleCss(css: string): string {
  return css.replace(/<\/style/gi, "<\\/style");
}

function renderThemeFontsLink(theme: OrgThemeInput | null): string {
  const fontsUrl = googleFontsUrlForTheme(theme);
  return fontsUrl ? `<link rel="stylesheet" href="${fontsUrl}">` : "";
}

/** Render the `<style>` CSS body for a hosted site page. */
export function renderSiteThemeCss(record: OrgThemeRecord | null, mode: SiteThemeMode = "inherit"): string {
  if (mode === "none") return "";
  const effectiveRecord = mode === "flamingo" ? null : record;
  const resolved = resolveOrgTheme(effectiveRecord);
  let css = `${renderThemeVariablesCss(resolved, effectiveRecord?.theme ?? null)}${SITE_THEME_BASE_CSS}`;
  const customCss = effectiveRecord?.theme.customCss?.trim();
  if (customCss) {
    css += `\n${safeInlineStyleCss(customCss)}`;
  }
  return css;
}

/** Render `<link>` (Google Fonts) + `<style id="flamingo-theme">` for `<head>`. */
export function renderSiteThemeHeadMarkup(record: OrgThemeRecord | null, mode: SiteThemeMode = "inherit"): string {
  if (mode === "none") return "";
  const effectiveRecord = mode === "flamingo" ? null : record;
  const css = renderSiteThemeCss(effectiveRecord, mode);
  if (!css) return "";
  return `${renderThemeFontsLink(effectiveRecord?.theme ?? null)}<style id="flamingo-theme">${css}</style>`;
}

/**
 * Render `:root` CSS variables and Google Fonts for the outer
 * Flamingo shell (`/sites/...`) so the top bar and built-in overlays inherit the org's theme
 * without executing arbitrary page `customCss` rules in the authenticated shell.
 */
export function renderShellThemeHeadMarkup(record: OrgThemeRecord | null, mode: SiteThemeMode = "inherit"): string {
  const effectiveRecord = mode === "flamingo" ? null : record;
  const resolved = resolveOrgTheme(effectiveRecord);
  let css = renderThemeVariablesCss(resolved, effectiveRecord?.theme ?? null);
  const safeCustomRootVars = extractSafeRootCustomPropsFromCss(effectiveRecord?.theme.customCss);
  if (Object.keys(safeCustomRootVars).length > 0) {
    css += formatRootRule(null, safeCustomRootVars, ":root");
  }
  return `${renderThemeFontsLink(effectiveRecord?.theme ?? null)}<style id="flamingo-shell-theme">${css}</style>`;
}

/** Background CSS value for the outer shell page (`/sites/...`) to avoid flashes before iframe paint. */
export function resolveShellBackgroundCss(record: OrgThemeRecord | null, mode: SiteThemeMode = "inherit"): {
  background: string;
  lightBackground?: string;
} {
  // Unstyled pages (`theme: "none"`) have a transparent iframe canvas with default dark browser text.
  if (mode === "none") {
    return { background: "#fff" };
  }
  const effectiveRecord = mode === "flamingo" ? null : record;
  const resolved = resolveOrgTheme(effectiveRecord);
  if (resolved.appearance === "light") {
    return { background: resolved.variables.light["--background"]! };
  }
  if (resolved.appearance === "system") {
    return {
      background: resolved.variables.dark["--background"]!,
      lightBackground: resolved.variables.light["--background"]!,
    };
  }
  return { background: resolved.variables.dark["--background"]! };
}
