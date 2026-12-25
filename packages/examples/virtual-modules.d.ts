/** Written by `./vite.ts` as the Worker is built: every example, its pack behind an `import()`. */
declare module "virtual:flamingo-examples" {
  export const EXAMPLES: ReadonlyArray<{
    name: string;
    title: string;
    commit: string;
    pack(): Promise<{ default: string }>;
  }>;
}
