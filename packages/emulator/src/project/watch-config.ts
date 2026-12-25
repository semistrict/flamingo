import { existsSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_RULES_FILENAME, PROJECT_MANIFEST_FILENAMES } from "@flamingo/protocol";

/**
 * Watch ONLY declarative config paths (`flamingo.rules`, `flamingo.jsonc`, `flamingo.json`,
 * `apis/`) in `projectDir`. The site's own files are watched apart from them (`../site/watch.ts`).
 */
export function watchLocalProjectConfig(
  projectDir: string,
  paths: { rulesFilename: string; apisDir: string },
  onReload: () => Promise<void>,
  debounceMs = 150,
): { close(): void } {
  const root = resolve(projectDir);
  const watchedRootFiles = new Set<string>([
    ...PROJECT_MANIFEST_FILENAMES,
    DEFAULT_RULES_FILENAME,
    paths.rulesFilename,
  ]);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let rerun = false;
  let closed = false;
  const watchers: FSWatcher[] = [];

  const trigger = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      if (closed) return;
      if (running) {
        rerun = true;
        return;
      }
      running = true;
      try {
        await onReload();
      } finally {
        running = false;
        if (rerun && !closed) {
          rerun = false;
          trigger();
        }
      }
    }, debounceMs);
  };

  const watchDirectory = (directory: string, isConfig: (filename: string | null) => boolean) => {
    if (!existsSync(directory)) return;
    try {
      const watcher = fsWatch(directory, { recursive: false }, (_eventType, filename) => {
        if (isConfig(filename)) trigger();
      });
      // As below, but said later: on macOS, when too many files are open.
      watcher.on("error", () => {});
      watchers.push(watcher);
    } catch {
      // The system watches no more: changes then need a restart.
    }
  };
  watchDirectory(root, (filename) => filename !== null && watchedRootFiles.has(filename));
  watchDirectory(paths.apisDir, (filename) => !filename?.startsWith("."));

  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          // Ignore close errors.
        }
      }
      watchers.length = 0;
    },
  };
}
