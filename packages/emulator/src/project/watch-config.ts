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

  if (existsSync(root)) {
    try {
      watchers.push(
        fsWatch(root, { recursive: false }, (_eventType, filename) => {
          if (!filename) return;
          const name = String(filename);
          if (watchedRootFiles.has(name)) {
            trigger();
          }
        }),
      );
    } catch {
      // Non-fatal if OS watcher unavailable.
    }
  }

  if (existsSync(paths.apisDir)) {
    try {
      watchers.push(
        fsWatch(paths.apisDir, { recursive: false }, (_eventType, filename) => {
          if (filename && String(filename).startsWith(".")) return;
          trigger();
        }),
      );
    } catch {
      // Non-fatal if directory watcher unavailable.
    }
  }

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
