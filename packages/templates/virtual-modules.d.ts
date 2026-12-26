/** Written by `./vite.ts` as the Worker is built: every template, its pack and its build each behind an `import()`. */
declare module "virtual:flamingo-templates" {
  export const TEMPLATES: ReadonlyArray<{
    name: string;
    title: string;
    description: string;
    commit: string;
    pack(): Promise<{ default: string }>;
    build(): Promise<{ default: import("./extract.ts").TemplateBuild | null }>;
  }>;
}
