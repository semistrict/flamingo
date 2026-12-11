import { utf8Bytes } from "../encoding.ts";
import { rsyncMd4 } from "./md4.ts";
import type { SshChannel } from "./server.ts";
import { isIgnoredSyncPath, joinVfsPath, normalizeVfsPath, type VirtualFile, type VirtualSyncFs } from "./vfs.ts";
import { AsyncByteReader, concatBytes } from "./wire.ts";

/**
 * Rsync `--server` wire protocol (protocol 28) over an SSH2 `exec` channel.
 *
 * Negotiating protocol 28 gives one uniform wire format across both macOS Apple `openrsync`
 * (protocol 27–29) and Linux GNU `rsync` 3.x (protocol 28–32), with identical phase counts
 * and single-step goodbye handshakes.
 */

const RSYNC_SERVER_PROTOCOL = 28;

// Protocol 29 itemize flags (`write_ndx_and_attrs` / `read_ndx_and_attrs`)
const ITEM_TRANSFER = 1 << 15; // 0x8000
const ITEM_BASIS_TYPE_FOLLOWS = 1 << 11; // 0x0800
const ITEM_XNAME_FOLLOWS = 1 << 12; // 0x1000

// Multiplex output message tags (protocol 29: header = ((tag + 7) << 24) | len)
const MSG_DATA = 0;
const MSG_ERROR_XFER = 1;
const MSG_INFO = 2;
const MSG_ERROR = 3;

// File-list flag bits (protocol 29)
const XMIT_TOP_DIR = 1 << 0; // 0x01
const XMIT_SAME_MODE = 1 << 1; // 0x02
const XMIT_EXTENDED_FLAGS = 1 << 2; // 0x04
const XMIT_SAME_UID = 1 << 3; // 0x08
const XMIT_SAME_GID = 1 << 4; // 0x10
const XMIT_SAME_NAME = 1 << 5; // 0x20
const XMIT_LONG_NAME = 1 << 6; // 0x40
const XMIT_SAME_TIME = 1 << 7; // 0x80
const XMIT_SAME_RDEV_MAJOR = 1 << 8; // 0x100
const XMIT_RDEV_MINOR_IS_SMALL = 1 << 10; // 0x400

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const S_IFCHR = 0o020000;
const S_IFBLK = 0o060000;

const MAX_FILE_BYTES = 32 * 1024 * 1024;
const textDecoder = new TextDecoder();

function isReg(mode: number): boolean {
  return (mode & S_IFMT) === S_IFREG;
}

function isDir(mode: number): boolean {
  return (mode & S_IFMT) === S_IFDIR;
}

function isLnk(mode: number): boolean {
  return (mode & S_IFMT) === S_IFLNK;
}

function isDev(mode: number): boolean {
  const t = mode & S_IFMT;
  return t === S_IFCHR || t === S_IFBLK;
}

function uint16LE(n: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(2));
  new DataView(b.buffer).setUint16(0, n & 0xffff, true);
  return b;
}

function int32LE(n: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(4));
  new DataView(b.buffer).setInt32(0, n | 0, true);
  return b;
}

function uint32LE(n: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(4));
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
}

function encodeLongInt(n: number): Uint8Array<ArrayBuffer> {
  if (n >= 0 && n <= 0x7fffffff) {
    return int32LE(n);
  }
  const b = new Uint8Array(new ArrayBuffer(12));
  const v = new DataView(b.buffer);
  v.setInt32(0, -1, true);
  v.setBigInt64(4, BigInt(n), true);
  return b;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function splitArgs(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === "\\" && i + 1 < command.length) cur += command[++i]!;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "\\" && i + 1 < command.length) cur += command[++i]!;
    else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        out.push(cur);
        cur = "";
      }
    } else cur += ch;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

export interface RsyncServerOptions {
  sender: boolean;
  dryRun: boolean;
  deleteMode: boolean;
  deleteExcluded: boolean;
  pruneEmptyDirs: boolean;
  recursive: boolean;
  dirs: boolean;
  preserveLinks: boolean;
  preservePerms: boolean;
  preserveTimes: boolean;
  preserveUid: boolean;
  preserveGid: boolean;
  preserveDevices: boolean;
  preserveSpecials: boolean;
  numericIds: boolean;
  alwaysChecksum: boolean;
  sizeOnly: boolean;
  ignoreTimes: boolean;
  compress: boolean;
  verbose: boolean;
  targetPath: string;
  trailingSlash: boolean;
}

export function parseRsyncServerArgs(command: string): RsyncServerOptions {
  const argv = splitArgs(command);
  const opts: RsyncServerOptions = {
    sender: false,
    dryRun: false,
    deleteMode: false,
    deleteExcluded: false,
    pruneEmptyDirs: false,
    recursive: false,
    dirs: false,
    preserveLinks: false,
    preservePerms: false,
    preserveTimes: false,
    preserveUid: false,
    preserveGid: false,
    preserveDevices: false,
    preserveSpecials: false,
    numericIds: false,
    alwaysChecksum: false,
    sizeOnly: false,
    ignoreTimes: false,
    compress: false,
    verbose: false,
    targetPath: "/",
    trailingSlash: true,
  };

  let afterDot = false;
  const positionals: string[] = [];

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (afterDot) {
      positionals.push(arg);
      continue;
    }
    if (arg === ".") {
      afterDot = true;
      continue;
    }
    if (arg.startsWith("--")) {
      switch (arg) {
        case "--server":
          break;
        case "--sender":
          opts.sender = true;
          break;
        case "--dry-run":
          opts.dryRun = true;
          break;
        case "--delete":
        case "--del":
        case "--delete-before":
        case "--delete-during":
        case "--delete-after":
        case "--delete-delay":
          opts.deleteMode = true;
          break;
        case "--delete-excluded":
          opts.deleteMode = true;
          opts.deleteExcluded = true;
          break;
        case "--prune-empty-dirs":
          opts.pruneEmptyDirs = true;
          break;
        case "--recursive":
          opts.recursive = true;
          break;
        case "--dirs":
          opts.dirs = true;
          break;
        case "--links":
          opts.preserveLinks = true;
          break;
        case "--perms":
          opts.preservePerms = true;
          break;
        case "--times":
          opts.preserveTimes = true;
          break;
        case "--owner":
          opts.preserveUid = true;
          break;
        case "--group":
          opts.preserveGid = true;
          break;
        case "--devices":
          opts.preserveDevices = true;
          break;
        case "--specials":
          opts.preserveSpecials = true;
          break;
        case "--numeric-ids":
          opts.numericIds = true;
          break;
        case "--checksum":
          opts.alwaysChecksum = true;
          break;
        case "--size-only":
          opts.sizeOnly = true;
          break;
        case "--ignore-times":
          opts.ignoreTimes = true;
          break;
        case "--compress":
          opts.compress = true;
          break;
        case "--verbose":
          opts.verbose = true;
          break;
        default:
          break;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j]!;
        // GNU rsync packs capability flags after `e.` (e.g. `-vlogDtpre.iLsfxCIvu`); stop parsing short options at `e`.
        if (ch === "e") break;
        switch (ch) {
          case "r":
            opts.recursive = true;
            break;
          case "d":
            opts.dirs = true;
            break;
          case "l":
            opts.preserveLinks = true;
            break;
          case "p":
            opts.preservePerms = true;
            break;
          case "t":
            opts.preserveTimes = true;
            break;
          case "o":
            opts.preserveUid = true;
            break;
          case "g":
            opts.preserveGid = true;
            break;
          case "D":
            opts.preserveDevices = true;
            opts.preserveSpecials = true;
            break;
          case "n":
            opts.dryRun = true;
            break;
          case "c":
            opts.alwaysChecksum = true;
            break;
          case "I":
            opts.ignoreTimes = true;
            break;
          case "z":
            opts.compress = true;
            break;
          case "v":
            opts.verbose = true;
            break;
          case "m":
            opts.pruneEmptyDirs = true;
            break;
          case "a":
            opts.recursive = true;
            opts.preserveLinks = true;
            opts.preservePerms = true;
            opts.preserveTimes = true;
            opts.preserveGid = true;
            opts.preserveUid = true;
            opts.preserveDevices = true;
            opts.preserveSpecials = true;
            break;
          default:
            break;
        }
      }
      continue;
    }
    positionals.push(arg);
  }

  const rawTarget = positionals[0] ?? "/";
  opts.targetPath = rawTarget;
  opts.trailingSlash = rawTarget === "/" || rawTarget === "." || rawTarget === "" || rawTarget.endsWith("/");
  return opts;
}

interface FlistEntry {
  name: string;
  size: number;
  mtime: number;
  mode: number;
  uid: number;
  gid: number;
  checksum?: Uint8Array<ArrayBuffer>;
}

/**
 * Rsync canonical file-list sort order (`f_name_cmp` in GNU rsync / openrsync).
 * - `"."` always sorts first.
 * - Protocol <= 28: bytewise lexicographical comparison with a virtual trailing `'/'` on directories.
 * - Protocol >= 29: at every directory level, non-directories sort before directories (and their contents).
 */
function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.byteLength, b.byteLength);
  for (let i = 0; i < len; i++) {
    const diff = a[i]! - b[i]!;
    if (diff !== 0) return diff;
  }
  return a.byteLength - b.byteLength;
}

function compareFlistEntry(a: FlistEntry, b: FlistEntry, proto: number): number {
  const aIsDot = a.name === ".";
  const bIsDot = b.name === ".";
  if (aIsDot && bIsDot) return 0;
  if (aIsDot) return -1;
  if (bIsDot) return 1;

  const aIsDir = isDir(a.mode);
  const bIsDir = isDir(b.mode);

  if (proto < 29) {
    // Pre-29 f_name_cmp: compare paths bytewise with a virtual trailing '/' on directories
    // (a directory still sorts immediately before its children).
    const aBytes = utf8Bytes(a.name);
    const bBytes = utf8Bytes(b.name);
    const maxLen = Math.max(aBytes.byteLength, bBytes.byteLength) + 1;
    for (let i = 0; i < maxLen; i++) {
      const ca = i < aBytes.byteLength ? aBytes[i]! : aIsDir && i === aBytes.byteLength ? 0x2f : 0;
      const cb = i < bBytes.byteLength ? bBytes[i]! : bIsDir && i === bBytes.byteLength ? 0x2f : 0;
      if (ca !== cb) return ca - cb;
      if (ca === 0) return 0;
    }
    return 0;
  }

  const aParts = a.name.split("/");
  const bParts = b.name.split("/");
  const maxDepth = Math.max(aParts.length, bParts.length);

  for (let i = 0; i < maxDepth; i++) {
    if (i >= aParts.length) return -1; // directory `a` sorts before its descendant `b`
    if (i >= bParts.length) return 1; // descendant `a` sorts after its ancestor directory `b`

    const aCompIsDir = i < aParts.length - 1 || aIsDir;
    const bCompIsDir = i < bParts.length - 1 || bIsDir;

    if (aCompIsDir !== bCompIsDir) {
      // Non-directories at this directory level always sort before directories.
      return aCompIsDir ? 1 : -1;
    }

    const cmp = compareBytes(utf8Bytes(aParts[i]!), utf8Bytes(bParts[i]!));
    if (cmp !== 0) return cmp;
  }
  return 0;
}

interface FilterRule {
  kind: "include" | "exclude";
  pattern: string;
}

function parseFilterRules(rawRules: readonly string[]): FilterRule[] {
  const out: FilterRule[] = [];
  for (const raw of rawRules) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("+ ")) {
      out.push({ kind: "include", pattern: trimmed.slice(2).trim() });
    } else if (trimmed.startsWith("- ")) {
      out.push({ kind: "exclude", pattern: trimmed.slice(2).trim() });
    } else if (trimmed.startsWith("+")) {
      out.push({ kind: "include", pattern: trimmed.slice(1).trim() });
    } else if (trimmed.startsWith("-")) {
      out.push({ kind: "exclude", pattern: trimmed.slice(1).trim() });
    } else {
      out.push({ kind: "exclude", pattern: trimmed });
    }
  }
  return out;
}

function globMatchSegment(pattern: string, value: string): boolean {
  // Simple `*` and `?` glob matcher
  const re = new RegExp(
    `^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`,
  );
  return re.test(value);
}

function matchesFilterPattern(pattern: string, relPath: string, isDirectory: boolean): boolean {
  let pat = pattern;
  const dirOnly = pat.endsWith("/");
  if (dirOnly) pat = pat.slice(0, -1);
  if (dirOnly && !isDirectory) return false;
  const anchored = pat.startsWith("/");
  if (anchored) pat = pat.slice(1);
  if (!pat) return false;

  if (anchored || pat.includes("/")) {
    return globMatchSegment(pat, relPath);
  }
  for (const seg of relPath.split("/")) {
    if (globMatchSegment(pat, seg)) return true;
  }
  return false;
}

function isExcludedByFilters(rules: readonly FilterRule[], relPath: string, isDirectory: boolean): boolean {
  for (const rule of rules) {
    if (matchesFilterPattern(rule.pattern, relPath, isDirectory)) {
      return rule.kind === "exclude";
    }
  }
  return false;
}

/** Buffered reader/writer for rsync protocol 29 (multiplexed stdout, raw stdin). */
class RsyncIo {
  readonly #reader: AsyncByteReader;
  readonly #channel: SshChannel;
  #muxOut = false;
  #outBuf: Uint8Array[] = [];
  #outLen = 0;
  totalRead = 0;
  totalWritten = 0;

  constructor(channel: SshChannel) {
    this.#channel = channel;
    this.#reader = new AsyncByteReader(channel.stdin);
  }

  enableMuxOut(): void {
    this.#muxOut = true;
  }

  async readExact(n: number): Promise<Uint8Array<ArrayBuffer>> {
    const data = await this.#reader.readExact(n);
    this.totalRead += data.byteLength;
    return data;
  }

  async readByte(): Promise<number> {
    const b = await this.readExact(1);
    return b[0]!;
  }

  async readInt32(): Promise<number> {
    const b = await this.readExact(4);
    return new DataView(b.buffer).getInt32(0, true);
  }

  async readUint16(): Promise<number> {
    const b = await this.readExact(2);
    return new DataView(b.buffer).getUint16(0, true);
  }

  /** Read rsync protocol 29 `ndx` + optional `iflags` (returns `{ ndx: -1, iflags: 0 }` on phase end). */
  async readNdxAndAttrs(proto: number): Promise<{ ndx: number; iflags: number }> {
    const ndx = await this.readInt32();
    if (ndx === -1) return { ndx: -1, iflags: 0 };
    if (proto < 29) return { ndx, iflags: ITEM_TRANSFER };
    const iflags = await this.readUint16();
    if (iflags & ITEM_BASIS_TYPE_FOLLOWS) {
      await this.readByte();
    }
    if (iflags & ITEM_XNAME_FOLLOWS) {
      const b0 = await this.readByte();
      const len = b0 & 0x80 ? ((b0 & 0x7f) << 8) | (await this.readByte()) : b0;
      if (len > 0) await this.readExact(len);
    }
    return { ndx, iflags };
  }

  queueNdxAndAttrs(proto: number, ndx: number, iflags = ITEM_TRANSFER): void {
    this.queueData(int32LE(ndx));
    if (proto >= 29) {
      this.queueData(uint16LE(iflags));
    }
  }

  async readLongInt(): Promise<number> {
    const lo = await this.readInt32();
    if (lo !== -1) return lo;
    const hi = await this.readExact(8);
    return Number(new DataView(hi.buffer).getBigInt64(0, true));
  }

  async writeRaw(bytes: Uint8Array): Promise<void> {
    this.totalWritten += bytes.byteLength;
    await this.#channel.writeStdout(bytes);
  }

  queueData(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    this.#outBuf.push(bytes);
    this.#outLen += bytes.byteLength;
  }

  async flushData(): Promise<void> {
    if (this.#outLen === 0) return;
    const combined = concatBytes(...this.#outBuf);
    this.#outBuf = [];
    this.#outLen = 0;
    if (!this.#muxOut) {
      await this.writeRaw(combined);
      return;
    }
    // Split into <= 32 KiB multiplexed MSG_DATA frames
    let offset = 0;
    while (offset < combined.byteLength) {
      const len = Math.min(32768, combined.byteLength - offset);
      await this.#writeMuxFrame(MSG_DATA, combined.subarray(offset, offset + len));
      offset += len;
    }
  }

  async writeMuxMessage(tag: number, text: string): Promise<void> {
    await this.flushData();
    const bytes = utf8Bytes(text);
    if (!this.#muxOut) {
      await this.#channel.writeStderr(bytes);
      return;
    }
    await this.#writeMuxFrame(tag, bytes);
  }

  async #writeMuxFrame(tag: number, payload: Uint8Array): Promise<void> {
    const header = uint32LE(((tag + 7) << 24) | (payload.byteLength & 0xffffff));
    const frame = concatBytes(header, payload);
    this.totalWritten += frame.byteLength;
    await this.#channel.writeStdout(frame);
  }
}

export async function runRsyncCommand(fs: VirtualSyncFs, command: string, channel: SshChannel): Promise<number> {
  const opts = parseRsyncServerArgs(command);

  if (opts.compress) {
    await channel.writeStderr(
      "flamingo rsync does not support -z/--compress (SSH already encrypts the stream); omit -z and retry.\n",
    );
    return 1;
  }

  if (!opts.sender && fs.readOnly) {
    await channel.writeStderr("flamingo sync token is read-only (pull only).\n");
    return 1;
  }

  const io = new RsyncIo(channel);

  // 1. Protocol version exchange (raw int32 LE both ways)
  await io.writeRaw(int32LE(RSYNC_SERVER_PROTOCOL));
  const clientProto = await io.readInt32();
  if (clientProto < 27) {
    await channel.writeStderr(`Unsupported rsync client protocol ${clientProto} (need >= 27).\n`);
    return 1;
  }
  const proto = Math.min(clientProto, RSYNC_SERVER_PROTOCOL);

  // 2. Checksum seed (raw int32 LE, server -> client)
  const seedBytes = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(4)));
  const checksumSeed = new DataView(seedBytes.buffer).getInt32(0, true);
  await io.writeRaw(seedBytes);

  // 3. Server stdout becomes multiplexed from here onward
  io.enableMuxOut();

  // 4. Read filter list when client sends one
  const shouldReadFilters = opts.sender || ((opts.deleteMode && !opts.deleteExcluded) || opts.pruneEmptyDirs);
  const rawFilterRules: string[] = [];
  if (shouldReadFilters) {
    while (true) {
      const len = await io.readInt32();
      if (len === 0) break;
      if (len < 0 || len > 65536) {
        await io.writeMuxMessage(MSG_ERROR_XFER, `Invalid rsync filter length: ${len}\n`);
        return 1;
      }
      const ruleBytes = await io.readExact(len);
      rawFilterRules.push(textDecoder.decode(ruleBytes));
    }
  }
  const filterRules = parseFilterRules(rawFilterRules);

  const targetRel = fs.resolvePath(opts.targetPath);

  if (opts.sender) {
    return await runServerSender(fs, opts, io, proto, checksumSeed, targetRel, filterRules);
  }
  return await runServerReceiver(fs, opts, io, proto, checksumSeed, targetRel, filterRules);
}

/* ----------------------------- Pull (Server = Sender) ----------------------------- */

async function runServerSender(
  fs: VirtualSyncFs,
  opts: RsyncServerOptions,
  io: RsyncIo,
  proto: number,
  checksumSeed: number,
  targetRel: string,
  filterRules: readonly FilterRule[],
): Promise<number> {
  const entries: FlistEntry[] = [];
  const fileByFlistName = new Map<string, VirtualFile>();

  const st = fs.stat(targetRel);
  if (!st) {
    await io.writeMuxMessage(MSG_ERROR_XFER, `flamingo: path not found: /${targetRel}\n`);
    // Send empty flist so client terminates cleanly with error code
    io.queueData(new Uint8Array([0]));
    if (opts.preserveUid && !opts.numericIds) io.queueData(int32LE(0));
    if (opts.preserveGid && !opts.numericIds) io.queueData(int32LE(0));
    io.queueData(int32LE(1));
    await io.flushData();
    return 1;
  }

  if (st.kind === "file") {
    const file = fs.getFile(targetRel)!;
    const baseName = targetRel.slice(targetRel.lastIndexOf("/") + 1);
    entries.push({
      name: baseName,
      size: file.bytes.byteLength,
      mtime: file.mtimeSec,
      mode: file.mode,
      uid: 0,
      gid: 0,
      ...(opts.alwaysChecksum ? { checksum: rsyncMd4(file.bytes, checksumSeed) } : {}),
    });
    fileByFlistName.set(baseName, file);
  } else {
    const stripPrefix = opts.trailingSlash
      ? targetRel
        ? `${targetRel}/`
        : ""
      : targetRel.includes("/")
        ? `${targetRel.slice(0, targetRel.lastIndexOf("/") + 1)}`
        : "";

    if (opts.trailingSlash && (opts.recursive || opts.dirs)) {
      entries.push({
        name: ".",
        size: 0,
        mtime: st.mtimeSec,
        mode: 0o040755,
        uid: 0,
        gid: 0,
      });
    }

    if (opts.recursive || opts.dirs) {
      for (const dir of fs.listDirs(targetRel)) {
        if (!dir) continue;
        if (opts.trailingSlash && dir === targetRel) continue;
        const name = stripPrefix ? (dir.startsWith(stripPrefix) ? dir.slice(stripPrefix.length) : dir) : dir;
        if (!name || isExcludedByFilters(filterRules, name, true)) continue;
        if (!opts.recursive && name.includes("/")) continue;
        entries.push({
          name,
          size: 0,
          mtime: st.mtimeSec,
          mode: 0o040755,
          uid: 0,
          gid: 0,
        });
      }

      for (const file of fs.listFiles(targetRel)) {
        const name = stripPrefix ? (file.path.startsWith(stripPrefix) ? file.path.slice(stripPrefix.length) : file.path) : file.path;
        if (!name || isExcludedByFilters(filterRules, name, false)) continue;
        if (!opts.recursive && name.includes("/")) continue;
        entries.push({
          name,
          size: file.bytes.byteLength,
          mtime: file.mtimeSec,
          mode: file.mode,
          uid: 0,
          gid: 0,
          ...(opts.alwaysChecksum ? { checksum: rsyncMd4(file.bytes, checksumSeed) } : {}),
        });
        fileByFlistName.set(name, file);
      }
    }
  }

  entries.sort((a, b) => compareFlistEntry(a, b, proto));

  // Send flist
  let totalFileSize = 0;
  let prevName = "";
  let prevMode = -1;
  let prevMtime = -1;
  let prevUid = -1;
  let prevGid = -1;

  for (const entry of entries) {
    if (isReg(entry.mode)) totalFileSize += entry.size;
    const nameBytes = utf8Bytes(entry.name);
    const prevBytes = utf8Bytes(prevName);
    let l1 = 0;
    const maxPrefix = Math.min(255, nameBytes.byteLength, prevBytes.byteLength);
    while (l1 < maxPrefix && nameBytes[l1] === prevBytes[l1]) l1 += 1;
    const suffix = nameBytes.subarray(l1);

    let flags = 0;
    if (entry.name === ".") flags |= XMIT_TOP_DIR;
    if (l1 > 0) flags |= XMIT_SAME_NAME;
    if (suffix.byteLength > 255) flags |= XMIT_LONG_NAME;
    if (entry.mode === prevMode) flags |= XMIT_SAME_MODE;
    if (entry.mtime === prevMtime) flags |= XMIT_SAME_TIME;
    if (opts.preserveUid && entry.uid === prevUid) flags |= XMIT_SAME_UID;
    if (opts.preserveGid && entry.gid === prevGid) flags |= XMIT_SAME_GID;
    if (flags === 0) flags |= XMIT_LONG_NAME; // flags byte must never be 0 (0 terminates flist)

    io.queueData(new Uint8Array([flags & 0xff]));
    if (flags & XMIT_SAME_NAME) io.queueData(new Uint8Array([l1]));
    if (flags & XMIT_LONG_NAME) io.queueData(int32LE(suffix.byteLength));
    else io.queueData(new Uint8Array([suffix.byteLength]));
    io.queueData(suffix);

    io.queueData(encodeLongInt(entry.size));
    if (!(flags & XMIT_SAME_TIME)) io.queueData(int32LE(entry.mtime));
    if (!(flags & XMIT_SAME_MODE)) io.queueData(int32LE(entry.mode));
    if (opts.preserveUid && !(flags & XMIT_SAME_UID)) io.queueData(int32LE(entry.uid));
    if (opts.preserveGid && !(flags & XMIT_SAME_GID)) io.queueData(int32LE(entry.gid));
    if (opts.alwaysChecksum && isReg(entry.mode)) {
      io.queueData(entry.checksum ?? rsyncMd4(new Uint8Array(0), checksumSeed));
    }

    prevName = entry.name;
    prevMode = entry.mode;
    prevMtime = entry.mtime;
    prevUid = entry.uid;
    prevGid = entry.gid;
  }

  // End of flist + uid/gid tables + io_error
  io.queueData(new Uint8Array([0]));
  if (opts.preserveUid && !opts.numericIds) io.queueData(int32LE(0));
  if (opts.preserveGid && !opts.numericIds) io.queueData(int32LE(0));
  io.queueData(int32LE(0)); // io_error = 0
  await io.flushData();

  // Phases: proto >= 29 has max_phase=2 (phases 0, 1, 2); proto < 29 has max_phase=1 (phases 0, 1).
  const totalPhases = proto >= 29 ? 3 : 2;
  for (let phase = 0; phase < totalPhases; phase++) {
    while (true) {
      const { ndx, iflags } = await io.readNdxAndAttrs(proto);
      if (ndx === -1) {
        io.queueData(int32LE(-1));
        await io.flushData();
        break;
      }

      const wantsTransfer = !opts.dryRun && (iflags & ITEM_TRANSFER) !== 0;
      let sumCount = 0;
      let sumBlength = 0;
      let sumS2length = 0;
      let sumRemainder = 0;
      if (wantsTransfer) {
        sumCount = await io.readInt32();
        sumBlength = await io.readInt32();
        sumS2length = await io.readInt32();
        sumRemainder = await io.readInt32();
        if (sumCount > 0) {
          await io.readExact(sumCount * (4 + sumS2length));
        }
      }

      const entry = entries[ndx];
      if (!entry) {
        await io.writeMuxMessage(MSG_ERROR_XFER, `Invalid rsync file index ${ndx}\n`);
        return 1;
      }

      // Echo file index, iflags, and (when transferring) sum_head + file literals + MD4
      io.queueNdxAndAttrs(proto, ndx, iflags);
      if (wantsTransfer) {
        io.queueData(int32LE(sumCount));
        io.queueData(int32LE(sumBlength));
        io.queueData(int32LE(sumS2length));
        io.queueData(int32LE(sumRemainder));

        const file = fileByFlistName.get(entry.name);
        const bytes = file?.bytes ?? new Uint8Array(new ArrayBuffer(0));
        let off = 0;
        while (off < bytes.byteLength) {
          const chunkLen = Math.min(32768, bytes.byteLength - off);
          io.queueData(int32LE(chunkLen));
          io.queueData(bytes.subarray(off, off + chunkLen));
          off += chunkLen;
        }
        io.queueData(int32LE(0)); // end-of-tokens
        io.queueData(rsyncMd4(bytes, checksumSeed));
      }
      await io.flushData();
    }
  }

  // Send stats: total_read, total_written, total_size
  io.queueData(encodeLongInt(io.totalRead));
  io.queueData(encodeLongInt(io.totalWritten));
  io.queueData(encodeLongInt(totalFileSize));
  await io.flushData();

  // Final goodbye handshake (protocol >= 24; two-way in protocol >= 29)
  if (proto >= 24) {
    await io.readInt32().catch(() => -1);
    if (proto >= 29) {
      io.queueData(int32LE(-1));
      await io.flushData();
    }
  }
  return 0;
}

/* ----------------------------- Push (Server = Receiver) ----------------------------- */

async function runServerReceiver(
  fs: VirtualSyncFs,
  opts: RsyncServerOptions,
  io: RsyncIo,
  proto: number,
  checksumSeed: number,
  targetRel: string,
  filterRules: readonly FilterRule[],
): Promise<number> {
  // 1. Read flist from client
  const entries: FlistEntry[] = [];
  let prevName = "";
  let prevMode = 0;
  let prevMtime = 0;
  let prevUid = 0;
  let prevGid = 0;

  while (true) {
    const b0 = await io.readByte();
    if (b0 === 0) break;
    let flags = b0;
    if (flags & XMIT_EXTENDED_FLAGS) {
      const b1 = await io.readByte();
      flags |= b1 << 8;
    }

    const l1 = flags & XMIT_SAME_NAME ? await io.readByte() : 0;
    const l2 = flags & XMIT_LONG_NAME ? await io.readInt32() : await io.readByte();
    if (l2 < 0 || l2 > 65536) {
      await io.writeMuxMessage(MSG_ERROR_XFER, `Invalid filename length in rsync flist: ${l2}\n`);
      return 1;
    }
    const suffix = await io.readExact(l2);
    const prevBytes = utf8Bytes(prevName);
    const fullNameBytes = concatBytes(prevBytes.subarray(0, l1), suffix);
    const name = textDecoder.decode(fullNameBytes);

    const size = await io.readLongInt();
    const mtime = flags & XMIT_SAME_TIME ? prevMtime : await io.readInt32();
    const mode = flags & XMIT_SAME_MODE ? prevMode : await io.readInt32();
    const uid = opts.preserveUid ? (flags & XMIT_SAME_UID ? prevUid : await io.readInt32()) : 0;
    const gid = opts.preserveGid ? (flags & XMIT_SAME_GID ? prevGid : await io.readInt32()) : 0;

    if (opts.preserveDevices && isDev(mode)) {
      if (!(flags & XMIT_SAME_RDEV_MAJOR)) await io.readInt32();
      if (flags & XMIT_RDEV_MINOR_IS_SMALL) await io.readByte();
      else await io.readInt32();
    }

    if (opts.preserveLinks && isLnk(mode)) {
      const linkLen = await io.readInt32();
      if (linkLen > 0) await io.readExact(linkLen);
    }

    let checksum: Uint8Array<ArrayBuffer> | undefined;
    if (opts.alwaysChecksum && isReg(mode)) {
      checksum = await io.readExact(16);
    }

    entries.push({ name, size, mtime, mode, uid, gid, checksum });
    prevName = name;
    prevMode = mode;
    prevMtime = mtime;
    prevUid = uid;
    prevGid = gid;
  }

  // Read uid/gid mapping tables if present (come BEFORE io_error in proto 29)
  if (opts.preserveUid && !opts.numericIds) {
    while (true) {
      const id = await io.readInt32();
      if (id === 0) break;
      const len = await io.readByte();
      if (len > 0) await io.readExact(len);
    }
  }
  if (opts.preserveGid && !opts.numericIds) {
    while (true) {
      const id = await io.readInt32();
      if (id === 0) break;
      const len = await io.readByte();
      if (len > 0) await io.readExact(len);
    }
  }

  // Client io_error
  await io.readInt32();

  // Sort flist identically to client
  entries.sort((a, b) => compareFlistEntry(a, b, proto));

  // Map each flist entry to its destination path in VirtualSyncFs
  const destPathFor = (name: string): string => {
    if (name === "." || name === "") return targetRel;
    if (!opts.trailingSlash && entries.length === 1 && isReg(entries[0]!.mode) && fs.stat(targetRel)?.kind !== "dir") {
      return targetRel;
    }
    return joinVfsPath(targetRel, name);
  };

  // Track present paths for `--delete`
  const incomingPaths = new Set<string>();

  // 2. Generator: request files that differ from current VFS state
  const requestedIndices = new Set<number>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const destPath = destPathFor(entry.name);
    if (isDir(entry.mode)) {
      if (!opts.dryRun && destPath && !isIgnoredSyncPath(destPath)) {
        fs.mkdir(destPath);
      }
      continue;
    }
    if (!isReg(entry.mode)) continue;
    if (isIgnoredSyncPath(destPath)) continue;

    incomingPaths.add(destPath);

    const existing = fs.getFile(destPath);
    let skip = false;
    if (existing && !opts.ignoreTimes) {
      if (opts.alwaysChecksum && entry.checksum) {
        skip = bytesEqual(rsyncMd4(existing.bytes, checksumSeed), entry.checksum);
      } else if (opts.sizeOnly) {
        skip = existing.bytes.byteLength === entry.size;
      } else if (opts.preserveTimes) {
        skip = existing.bytes.byteLength === entry.size && existing.mtimeSec === entry.mtime;
      }
    }

    if (skip) continue;
    requestedIndices.add(i);
    // Request whole-file transfer (sum_head = 0,0,0,0 when not dry-run)
    io.queueNdxAndAttrs(proto, i, ITEM_TRANSFER);
    if (!opts.dryRun) {
      io.queueData(int32LE(0));
      io.queueData(int32LE(0));
      io.queueData(int32LE(0));
      io.queueData(int32LE(0));
    }
  }

  // End of generator phase 1
  io.queueData(int32LE(-1));
  await io.flushData();

  // 3. Receiver: read file deltas/literals sent by client
  let transferError: string | null = null;
  while (true) {
    const { ndx, iflags } = await io.readNdxAndAttrs(proto);
    if (ndx === -1) break;

    const entry = entries[ndx];
    if (!entry) {
      transferError = `Invalid rsync file index ${ndx}.`;
      break;
    }

    if (!opts.dryRun && (iflags & ITEM_TRANSFER) !== 0) {
      // Read echoed sum_head
      await io.readInt32();
      await io.readInt32();
      await io.readInt32();
      await io.readInt32();

      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const token = await io.readInt32();
        if (token === 0) break;
        if (token < 0) {
          transferError = `Unexpected block-match token ${token} when whole-file transfer was requested.`;
          break;
        }
        if (total + token > MAX_FILE_BYTES) {
          transferError = `File '${entry.name}' exceeds ${MAX_FILE_BYTES} byte sync limit.`;
          break;
        }
        const chunk = await io.readExact(token);
        chunks.push(chunk);
        total += chunk.byteLength;
      }
      if (transferError) break;

      const remoteHash = await io.readExact(16);
      const fileBytes = concatBytes(...chunks);
      const localHash = rsyncMd4(fileBytes, checksumSeed);
      if (!bytesEqual(remoteHash, localHash)) {
        transferError = `Checksum mismatch on '${entry.name}'.`;
        break;
      }

      const destPath = destPathFor(entry.name);
      fs.writeFile(destPath, fileBytes, entry.mtime);
    }
  }

  // 4. Handle `--delete`: remove existing files under targetRel absent from incomingPaths
  if (!transferError && opts.deleteMode) {
    for (const existing of fs.listFiles(targetRel)) {
      if (incomingPaths.has(existing.path)) continue;
      const relToTarget = targetRel ? existing.path.slice(targetRel.length + 1) : existing.path;
      if (!opts.deleteExcluded && isExcludedByFilters(filterRules, relToTarget, false)) continue;
      if (!opts.dryRun) {
        fs.deleteFile(existing.path);
      } else {
        // Still record deleted path for dry-run reporting
        fs.deleteFile(existing.path);
      }
    }
  }

  // 5. Commit to Flamingo (validate, checkpoint, apply) BEFORE completing phase 2!
  let exitCode = 0;
  if (transferError) {
    await io.writeMuxMessage(MSG_ERROR_XFER, `flamingo sync error: ${transferError}\n`);
    exitCode = 1;
  } else if (fs.hasMutations || (opts.dryRun && (requestedIndices.size > 0 || opts.deleteMode))) {
    try {
      const targetPrefix =
        fs.rootPrefix ||
        (targetRel === "pages" || targetRel.startsWith("pages/") ? "pages" : "");
      const report = await fs.commit({
        protocol: "rsync",
        dryRun: opts.dryRun,
        prune: opts.deleteMode,
        targetPrefix: normalizeVfsPath(targetPrefix),
      });
      if (opts.dryRun && requestedIndices.size > 0 && !report.changed) {
        await io.writeMuxMessage(
          MSG_INFO,
          `Flamingo dry-run: would transfer ${requestedIndices.size} file(s).\n`,
        );
      } else if (report.summary) {
        await io.writeMuxMessage(MSG_INFO, `${report.summary}\n`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await io.writeMuxMessage(MSG_ERROR_XFER, `flamingo sync failed: ${msg}\n`);
      exitCode = 1;
    }
  }

  // 6. Remaining phase & final goodbye (protocol 28: phase 1 -1/-1, then server sends final -1;
  //    in push mode the client already has its own transfer stats and does not send stats over the wire)
  io.queueData(int32LE(-1)); // phase 1 end
  await io.flushData();
  await io.readInt32().catch(() => -1); // sender's phase 1 end

  if (proto >= 29) {
    io.queueData(int32LE(-1)); // phase 2 end
    await io.flushData();
    await io.readInt32().catch(() => -1);
  }

  // Final goodbye int32(-1) from server (protocol >= 24)
  if (proto >= 24) {
    io.queueData(int32LE(-1));
    await io.flushData();
  }

  return exitCode;
}
