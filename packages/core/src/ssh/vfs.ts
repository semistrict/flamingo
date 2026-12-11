/**
 * In-memory virtual filesystem shared by the SFTP v3, legacy SCP, and rsync handlers.
 *
 * Paths are normalized POSIX relative paths without a leading slash (`""` is the root,
 * `"flamingo.jsonc"`, `"pages/index.html"`, etc.). Noise files (`.git/**`, `node_modules/**`,
 * `.DS_Store`, `Thumbs.db`, `.flamingo.json`) are silently accepted on upload without dirtying
 * the real project tree, so `scp -r ./ ...` in a repository never corrupts or fails a sync.
 */

export interface VirtualFile {
  path: string;
  bytes: Uint8Array<ArrayBuffer>;
  mtimeSec: number;
  mode: number;
}

export interface VirtualDirEntry {
  name: string;
  kind: "file" | "dir";
  size: number;
  mtimeSec: number;
  mode: number;
}

export interface VirtualStat {
  kind: "file" | "dir";
  size: number;
  mtimeSec: number;
  mode: number;
}

export interface SyncCommitOptions {
  protocol: "rsync" | "sftp" | "scp";
  dryRun: boolean;
  prune: boolean;
  /** Subtree targeted by the client (e.g. `""` for project root, `"pages"` for pages only). */
  targetPrefix: string;
  /** Paths created or overwritten during the session. */
  writtenPaths: ReadonlySet<string>;
  /** Paths explicitly removed or pruned during the session. */
  deletedPaths: ReadonlySet<string>;
  /** Final snapshot of all non-ignored files in the virtual filesystem. */
  files: ReadonlyMap<string, VirtualFile>;
}

export interface SyncCommitReport {
  changed: boolean;
  summary: string;
}

export type SyncCommitFn = (options: SyncCommitOptions) => Promise<SyncCommitReport>;

const IGNORED_SEGMENTS = new Set([".git", "node_modules", ".DS_Store", "Thumbs.db", ".flamingo.json"]);

/** Normalize a client-supplied POSIX path into a clean relative path (`""` for root). Rejects `..` escapes. */
export function normalizeVfsPath(raw: string): string {
  const cleaned = raw.replaceAll("\\", "/").trim();
  const parts = cleaned.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(part);
  }
  return stack.join("/");
}

/** Join two normalized relative paths. */
export function joinVfsPath(base: string, rel: string): string {
  const b = normalizeVfsPath(base);
  const r = normalizeVfsPath(rel);
  if (!b) return r;
  if (!r) return b;
  return `${b}/${r}`;
}

/** Whether a path is local tooling noise that should be ignored rather than synced to Flamingo. */
export function isIgnoredSyncPath(relPath: string): boolean {
  if (!relPath) return false;
  for (const seg of relPath.split("/")) {
    if (IGNORED_SEGMENTS.has(seg)) return true;
  }
  return false;
}

/**
 * In-memory mutable view over a database's virtual project files.
 * Enforces optional `readOnly` mode and optional `rootPrefix` confinement (e.g. `"pages"`).
 */
export class VirtualSyncFs {
  readonly readOnly: boolean;
  readonly rootPrefix: string;
  readonly #files = new Map<string, VirtualFile>();
  readonly #dirs = new Set<string>([""]);
  readonly #written = new Set<string>();
  readonly #deleted = new Set<string>();
  readonly #commitFn: SyncCommitFn;
  readonly #nowSec: number;
  #committed = false;

  constructor(options: {
    files: readonly VirtualFile[];
    readOnly: boolean;
    rootPrefix?: string;
    commit: SyncCommitFn;
    nowSec?: number;
  }) {
    this.readOnly = options.readOnly;
    this.rootPrefix = normalizeVfsPath(options.rootPrefix ?? "");
    this.#commitFn = options.commit;
    this.#nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
    if (this.rootPrefix) this.#addDirAncestors(this.rootPrefix);
    for (const file of options.files) {
      const path = normalizeVfsPath(file.path);
      if (!path) continue;
      this.#files.set(path, { ...file, path });
      this.#addDirAncestors(parentDir(path));
    }
  }

  #addDirAncestors(dir: string): void {
    let cur = dir;
    while (cur) {
      this.#dirs.add(cur);
      cur = parentDir(cur);
    }
    this.#dirs.add("");
  }

  /** Resolve a client path against `rootPrefix` confinement. Throws if escaping `rootPrefix`. */
  resolvePath(clientPath: string): string {
    const norm = normalizeVfsPath(clientPath);
    if (!this.rootPrefix) return norm;
    if (!norm) return this.rootPrefix;
    if (norm === this.rootPrefix || norm.startsWith(`${this.rootPrefix}/`)) return norm;
    // Allow clients targeting `/index.html` when confined to `pages` by prefixing `rootPrefix`.
    return `${this.rootPrefix}/${norm}`;
  }

  getFile(path: string): VirtualFile | undefined {
    return this.#files.get(normalizeVfsPath(path));
  }

  stat(path: string): VirtualStat | null {
    const norm = normalizeVfsPath(path);
    const file = this.#files.get(norm);
    if (file) {
      return { kind: "file", size: file.bytes.byteLength, mtimeSec: file.mtimeSec, mode: file.mode };
    }
    if (this.#dirs.has(norm)) {
      return { kind: "dir", size: 0, mtimeSec: this.#nowSec, mode: 0o040755 };
    }
    return null;
  }

  listDir(dirPath: string): VirtualDirEntry[] {
    const norm = normalizeVfsPath(dirPath);
    if (!this.#dirs.has(norm)) return [];
    const prefix = norm ? `${norm}/` : "";
    const entries = new Map<string, VirtualDirEntry>();

    for (const dir of this.#dirs) {
      if (!dir || dir === norm) continue;
      if (prefix && !dir.startsWith(prefix)) continue;
      const rest = dir.slice(prefix.length);
      const slash = rest.indexOf("/");
      const childName = slash === -1 ? rest : rest.slice(0, slash);
      if (!childName || entries.has(childName)) continue;
      entries.set(childName, {
        name: childName,
        kind: "dir",
        size: 0,
        mtimeSec: this.#nowSec,
        mode: 0o040755,
      });
    }

    for (const file of this.#files.values()) {
      if (prefix && !file.path.startsWith(prefix)) continue;
      const rest = file.path.slice(prefix.length);
      if (!rest || rest.includes("/")) continue;
      entries.set(rest, {
        name: rest,
        kind: "file",
        size: file.bytes.byteLength,
        mtimeSec: file.mtimeSec,
        mode: file.mode,
      });
    }

    return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  listFiles(dirPrefix = ""): VirtualFile[] {
    const norm = normalizeVfsPath(dirPrefix);
    const prefix = norm ? `${norm}/` : "";
    const out: VirtualFile[] = [];
    for (const file of this.#files.values()) {
      if (!norm || file.path === norm || file.path.startsWith(prefix)) {
        out.push(file);
      }
    }
    out.sort((a, b) => a.path.localeCompare(b.path));
    return out;
  }

  listDirs(dirPrefix = ""): string[] {
    const norm = normalizeVfsPath(dirPrefix);
    const prefix = norm ? `${norm}/` : "";
    const out: string[] = [];
    for (const dir of this.#dirs) {
      if (!norm || dir === norm || dir.startsWith(prefix)) {
        out.push(dir);
      }
    }
    out.sort((a, b) => a.localeCompare(b));
    return out;
  }

  mkdir(path: string): void {
    if (this.readOnly) throw new Error("Sync session is read-only.");
    const norm = normalizeVfsPath(path);
    if (!norm || isIgnoredSyncPath(norm)) return;
    this.#addDirAncestors(norm);
  }

  writeFile(path: string, bytes: Uint8Array<ArrayBuffer>, mtimeSec?: number): void {
    if (this.readOnly) throw new Error("Sync session is read-only.");
    const norm = normalizeVfsPath(path);
    if (!norm) throw new Error("Cannot write to root directory.");
    if (isIgnoredSyncPath(norm)) return;
    this.#addDirAncestors(parentDir(norm));
    this.#files.set(norm, {
      path: norm,
      bytes,
      mtimeSec: mtimeSec ?? this.#nowSec,
      mode: 0o100644,
    });
    this.#written.add(norm);
    this.#deleted.delete(norm);
  }

  deleteFile(path: string): boolean {
    if (this.readOnly) throw new Error("Sync session is read-only.");
    const norm = normalizeVfsPath(path);
    if (!norm || isIgnoredSyncPath(norm)) return false;
    const existed = this.#files.delete(norm);
    if (existed) {
      this.#deleted.add(norm);
      this.#written.delete(norm);
    }
    return existed;
  }

  deleteDir(path: string): boolean {
    if (this.readOnly) throw new Error("Sync session is read-only.");
    const norm = normalizeVfsPath(path);
    if (!norm) return false;
    const prefix = `${norm}/`;
    for (const p of [...this.#files.keys()]) {
      if (p.startsWith(prefix)) {
        this.#files.delete(p);
        this.#deleted.add(p);
        this.#written.delete(p);
      }
    }
    for (const d of [...this.#dirs]) {
      if (d === norm || d.startsWith(prefix)) {
        this.#dirs.delete(d);
      }
    }
    return true;
  }

  rename(oldPath: string, newPath: string): void {
    if (this.readOnly) throw new Error("Sync session is read-only.");
    const from = normalizeVfsPath(oldPath);
    const to = normalizeVfsPath(newPath);
    const file = this.#files.get(from);
    if (!file) throw new Error(`No such file: ${from}`);
    this.#files.delete(from);
    if (!isIgnoredSyncPath(from)) {
      this.#deleted.add(from);
      this.#written.delete(from);
    }
    this.writeFile(to, file.bytes, file.mtimeSec);
  }

  get hasMutations(): boolean {
    return this.#written.size > 0 || this.#deleted.size > 0;
  }

  async commit(options: {
    protocol: "rsync" | "sftp" | "scp";
    dryRun: boolean;
    prune: boolean;
    targetPrefix: string;
  }): Promise<SyncCommitReport> {
    if (this.#committed) {
      return { changed: false, summary: "" };
    }
    this.#committed = true;
    return this.#commitFn({
      ...options,
      targetPrefix: normalizeVfsPath(options.targetPrefix),
      writtenPaths: this.#written,
      deletedPaths: this.#deleted,
      files: this.#files,
    });
  }
}

export function parentDir(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? "" : path.slice(0, idx);
}
