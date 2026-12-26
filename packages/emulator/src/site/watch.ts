import { watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";

/** What a watcher looks at each time something changes. */
export interface WatchedState {
  /** Absolute paths of the directories to watch. */
  directories: readonly string[];
  /** Changes when what is watched does; null while there is nothing worth announcing. */
  revision: string | null;
}

/**
 * Says when the state that `look` finds has changed. Each directory is watched by itself, so that
 * those `look` leaves out (`node_modules`, for one) cost nothing.
 */
export class ChangeWatcher {
  readonly #look: () => Promise<WatchedState>;
  readonly #onChange: (revision: string) => Promise<void>;
  /** By path and inode: a directory that was replaced is another one. Once deleted it is gone from here, as Linux soon gives its inode to the next. */
  readonly #watchers = new Map<string, FSWatcher>();
  #revision: string | null = null;
  #looking = false;
  #lookAgain = false;
  #closed = false;

  constructor(look: () => Promise<WatchedState>, onChange: (revision: string) => Promise<void>) {
    this.#look = look;
    this.#onChange = onChange;
  }

  /** What was last seen. */
  get revision(): string | null {
    return this.#revision;
  }

  /** Look now, and from then on whenever something changes. */
  async start(): Promise<void> {
    await this.#update();
  }

  close(): void {
    this.#closed = true;
    for (const watcher of this.#watchers.values()) watcher.close();
    this.#watchers.clear();
  }

  async #update(): Promise<void> {
    this.#lookAgain = true;
    if (this.#looking) return;
    this.#looking = true;
    try {
      while (this.#lookAgain && !this.#closed) {
        this.#lookAgain = false;
        const { directories, revision } = await this.#look();
        // A directory may have changed between the look and being watched, so there is another look.
        if (await this.#watchOnly(directories)) this.#lookAgain = true;
        else if (revision !== null && revision !== this.#revision) await this.#announce(revision);
      }
    } finally {
      this.#looking = false;
    }
  }

  async #announce(revision: string): Promise<void> {
    const isFirst = this.#revision === null;
    this.#revision = revision;
    if (!isFirst && !this.#closed) await this.#onChange(revision);
  }

  #stopWatching(key: string, watcher: FSWatcher): void {
    watcher.close();
    if (this.#watchers.get(key) === watcher) this.#watchers.delete(key);
  }

  /** Watch these directories and no others. True when some were not watched before. */
  async #watchOnly(directories: readonly string[]): Promise<boolean> {
    const wanted = new Map<string, string>();
    for (const directory of directories) {
      const info = await stat(directory).catch(() => null);
      if (info) wanted.set(`${info.ino} ${directory}`, directory);
    }
    if (this.#closed) return false;
    for (const [key, watcher] of this.#watchers) {
      if (!wanted.has(key)) this.#stopWatching(key, watcher);
    }
    let added = false;
    for (const [key, directory] of wanted) {
      if (this.#watchers.has(key)) continue;
      try {
        const watcher = watch(directory, (event, name) => {
          // Its own name: the directory itself was deleted or moved.
          if (event === "rename" && name === basename(directory)) this.#stopWatching(key, watcher);
          // What fails is reading a file that has just gone, and that is another change.
          this.#update().catch(() => {});
        });
        // Deleted, on some systems. Its parent's watcher says the same.
        watcher.on("error", () => {});
        this.#watchers.set(key, watcher);
        added = true;
      } catch {
        // Gone already, or the system watches no more: pages then need reloading by hand.
      }
    }
    return added;
  }
}
