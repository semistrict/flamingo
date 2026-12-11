import type { SshChannel } from "./server.ts";
import { isIgnoredSyncPath, joinVfsPath, normalizeVfsPath, type VirtualSyncFs } from "./vfs.ts";
import { AsyncByteReader, readUint32BE, SshBufferReader, SshBufferWriter } from "./wire.ts";

/**
 * SFTP v3 (`draft-ietf-secsh-filexfer-02`) subsystem server over an SSH2 channel.
 * Powers modern OpenSSH `scp -r` (macOS, Linux, and Windows) as well as interactive `sftp`.
 */

const SSH_FXP_INIT = 1;
const SSH_FXP_VERSION = 2;
const SSH_FXP_OPEN = 3;
const SSH_FXP_CLOSE = 4;
const SSH_FXP_READ = 5;
const SSH_FXP_WRITE = 6;
const SSH_FXP_LSTAT = 7;
const SSH_FXP_FSTAT = 8;
const SSH_FXP_SETSTAT = 9;
const SSH_FXP_FSETSTAT = 10;
const SSH_FXP_OPENDIR = 11;
const SSH_FXP_READDIR = 12;
const SSH_FXP_REMOVE = 13;
const SSH_FXP_MKDIR = 14;
const SSH_FXP_RMDIR = 15;
const SSH_FXP_REALPATH = 16;
const SSH_FXP_STAT = 17;
const SSH_FXP_RENAME = 18;
const SSH_FXP_STATUS = 101;
const SSH_FXP_HANDLE = 102;
const SSH_FXP_DATA = 103;
const SSH_FXP_NAME = 104;
const SSH_FXP_ATTRS = 105;

const SSH_FX_OK = 0;
const SSH_FX_EOF = 1;
const SSH_FX_NO_SUCH_FILE = 2;
const SSH_FX_PERMISSION_DENIED = 3;
const SSH_FX_FAILURE = 4;
const SSH_FX_OP_UNSUPPORTED = 8;

const SSH_FXF_WRITE = 0x00000002;
const SSH_FXF_APPEND = 0x00000004;
const SSH_FXF_CREAT = 0x00000008;
const SSH_FXF_TRUNC = 0x00000010;

const SSH_FILEXFER_ATTR_SIZE = 0x00000001;
const SSH_FILEXFER_ATTR_PERMISSIONS = 0x00000004;
const SSH_FILEXFER_ATTR_ACMODTIME = 0x00000008;

const MAX_SFTP_PACKET = 4 * 1024 * 1024;
const MAX_VIRTUAL_FILE_BYTES = 32 * 1024 * 1024;

interface OpenFileHandle {
  kind: "file";
  path: string;
  writable: boolean;
  ignored: boolean;
  /** Growable byte buffer for writes (or snapshot for reads). */
  buf: Uint8Array<ArrayBuffer>;
  size: number;
  dirty: boolean;
}

interface OpenDirHandle {
  kind: "dir";
  path: string;
  sent: boolean;
}

type SftpHandle = OpenFileHandle | OpenDirHandle;

function writeAttrs(w: SshBufferWriter, size: number, mode: number, mtimeSec: number): void {
  const flags = SSH_FILEXFER_ATTR_SIZE | SSH_FILEXFER_ATTR_PERMISSIONS | SSH_FILEXFER_ATTR_ACMODTIME;
  w.writeUint32(flags);
  w.writeUint64(BigInt(size));
  w.writeUint32(mode);
  w.writeUint32(mtimeSec >>> 0);
  w.writeUint32(mtimeSec >>> 0);
}

function formatLongName(name: string, kind: "file" | "dir", size: number): string {
  const perms = kind === "dir" ? "drwxr-xr-x" : "-rw-r--r--";
  return `${perms} 1 flamingo flamingo ${String(size).padStart(8)} Jan  1 00:00 ${name}`;
}

function toDisplayPath(rel: string): string {
  return rel ? `/${rel}` : "/";
}

function skipAttrs(r: SshBufferReader): void {
  if (r.remaining < 4) return;
  const flags = r.readUint32();
  if (flags & 0x01) r.readUint64(); // size
  if (flags & 0x02) {
    r.readUint32(); // uid
    r.readUint32(); // gid
  }
  if (flags & 0x04) r.readUint32(); // permissions
  if (flags & 0x08) {
    r.readUint32(); // atime
    r.readUint32(); // mtime
  }
  if (flags & 0x80000000) {
    const count = r.readUint32();
    for (let i = 0; i < count; i++) {
      r.readStringBytes();
      r.readStringBytes();
    }
  }
}

export async function runSftpSubsystem(fs: VirtualSyncFs, channel: SshChannel): Promise<number> {
  const reader = new AsyncByteReader(channel.stdin);
  const handles = new Map<string, SftpHandle>();
  let nextHandleId = 1;
  const touchState: { prefix: string | null } = { prefix: null };

  const sendPacket = async (payload: Uint8Array): Promise<void> => {
    const framed = new SshBufferWriter().writeUint32(payload.byteLength).writeRaw(payload).toUint8Array();
    await channel.writeStdout(framed);
  };

  const sendStatus = (reqId: number, code: number, message = ""): Promise<void> =>
    sendPacket(
      new SshBufferWriter()
        .writeByte(SSH_FXP_STATUS)
        .writeUint32(reqId)
        .writeUint32(code)
        .writeString(message)
        .writeString("en")
        .toUint8Array(),
    );

  const trackPrefix = (relPath: string): void => {
    if (touchState.prefix === null) {
      touchState.prefix = relPath;
      return;
    }
    // Common directory prefix of written paths
    const a = touchState.prefix.split("/").filter(Boolean);
    const b = relPath.split("/").filter(Boolean);
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
    touchState.prefix = a.slice(0, i).join("/");
  };

  while (true) {
    const lenBytes = await reader.readExactOrEof(4);
    if (!lenBytes) break;
    const len = readUint32BE(lenBytes, 0);
    if (len < 1 || len > MAX_SFTP_PACKET) {
      throw new Error(`Invalid SFTP packet length: ${len}`);
    }
    const body = await reader.readExact(len);
    const type = body[0]!;
    const r = new SshBufferReader(body, 1);

    if (type === SSH_FXP_INIT) {
      await sendPacket(new SshBufferWriter().writeByte(SSH_FXP_VERSION).writeUint32(3).toUint8Array());
      continue;
    }

    const reqId = r.readUint32();

    switch (type) {
      case SSH_FXP_REALPATH: {
        const rawPath = r.readString();
        const rel = rawPath === "." || rawPath === "" ? fs.rootPrefix : fs.resolvePath(rawPath);
        const display = toDisplayPath(rel);
        const w = new SshBufferWriter()
          .writeByte(SSH_FXP_NAME)
          .writeUint32(reqId)
          .writeUint32(1)
          .writeString(display)
          .writeString(formatLongName(display, "dir", 0));
        writeAttrs(w, 0, 0o040755, Math.floor(Date.now() / 1000));
        await sendPacket(w.toUint8Array());
        break;
      }

      case SSH_FXP_STAT:
      case SSH_FXP_LSTAT: {
        const rawPath = r.readString();
        const rel = fs.resolvePath(rawPath);
        const st = fs.stat(rel);
        if (!st) {
          await sendStatus(reqId, SSH_FX_NO_SUCH_FILE, `No such file or directory: ${rawPath}`);
          break;
        }
        const w = new SshBufferWriter().writeByte(SSH_FXP_ATTRS).writeUint32(reqId);
        writeAttrs(w, st.size, st.mode, st.mtimeSec);
        await sendPacket(w.toUint8Array());
        break;
      }

      case SSH_FXP_FSTAT: {
        const handleId = r.readString();
        const h = handles.get(handleId);
        if (!h) {
          await sendStatus(reqId, SSH_FX_FAILURE, "Invalid handle.");
          break;
        }
        const w = new SshBufferWriter().writeByte(SSH_FXP_ATTRS).writeUint32(reqId);
        if (h.kind === "dir") {
          writeAttrs(w, 0, 0o040755, Math.floor(Date.now() / 1000));
        } else {
          writeAttrs(w, h.size, 0o100644, Math.floor(Date.now() / 1000));
        }
        await sendPacket(w.toUint8Array());
        break;
      }

      case SSH_FXP_SETSTAT:
      case SSH_FXP_FSETSTAT: {
        // Accept chmod/utimes calls silently (Flamingo virtual files use fixed permissions).
        await sendStatus(reqId, SSH_FX_OK);
        break;
      }

      case SSH_FXP_OPENDIR: {
        const rawPath = r.readString();
        const rel = fs.resolvePath(rawPath);
        const st = fs.stat(rel);
        if (!st || st.kind !== "dir") {
          await sendStatus(reqId, SSH_FX_NO_SUCH_FILE, `Not a directory: ${rawPath}`);
          break;
        }
        const id = `d${nextHandleId++}`;
        handles.set(id, { kind: "dir", path: rel, sent: false });
        await sendPacket(new SshBufferWriter().writeByte(SSH_FXP_HANDLE).writeUint32(reqId).writeString(id).toUint8Array());
        break;
      }

      case SSH_FXP_READDIR: {
        const handleId = r.readString();
        const h = handles.get(handleId);
        if (!h || h.kind !== "dir") {
          await sendStatus(reqId, SSH_FX_FAILURE, "Invalid directory handle.");
          break;
        }
        if (h.sent) {
          await sendStatus(reqId, SSH_FX_EOF, "End of directory.");
          break;
        }
        h.sent = true;
        const entries = fs.listDir(h.path);
        const w = new SshBufferWriter().writeByte(SSH_FXP_NAME).writeUint32(reqId).writeUint32(entries.length);
        for (const entry of entries) {
          w.writeString(entry.name);
          w.writeString(formatLongName(entry.name, entry.kind, entry.size));
          writeAttrs(w, entry.size, entry.mode, entry.mtimeSec);
        }
        await sendPacket(w.toUint8Array());
        break;
      }

      case SSH_FXP_OPEN: {
        const rawPath = r.readString();
        const pflags = r.readUint32();
        skipAttrs(r);
        const rel = fs.resolvePath(rawPath);
        const writable = (pflags & (SSH_FXF_WRITE | SSH_FXF_CREAT | SSH_FXF_TRUNC | SSH_FXF_APPEND)) !== 0;

        if (writable && fs.readOnly) {
          await sendStatus(reqId, SSH_FX_PERMISSION_DENIED, "Sync token is read-only.");
          break;
        }

        const ignored = isIgnoredSyncPath(rel);
        const existing = fs.getFile(rel);
        if (!writable && !existing) {
          await sendStatus(reqId, SSH_FX_NO_SUCH_FILE, `No such file: ${rawPath}`);
          break;
        }

        const shouldTruncate = (pflags & SSH_FXF_TRUNC) !== 0 || !existing;
        const initialBytes = shouldTruncate
          ? new Uint8Array(new ArrayBuffer(0))
          : new Uint8Array(existing.bytes.slice(0));
        const id = `f${nextHandleId++}`;
        handles.set(id, {
          kind: "file",
          path: rel,
          writable,
          ignored,
          buf: initialBytes,
          size: initialBytes.byteLength,
          dirty: writable && shouldTruncate && !ignored,
        });
        await sendPacket(new SshBufferWriter().writeByte(SSH_FXP_HANDLE).writeUint32(reqId).writeString(id).toUint8Array());
        break;
      }

      case SSH_FXP_READ: {
        const handleId = r.readString();
        const offset = Number(r.readUint64());
        const maxLen = Math.min(r.readUint32(), 65536);
        const h = handles.get(handleId);
        if (!h || h.kind !== "file") {
          await sendStatus(reqId, SSH_FX_FAILURE, "Invalid file handle.");
          break;
        }
        if (offset >= h.size) {
          await sendStatus(reqId, SSH_FX_EOF, "EOF");
          break;
        }
        const end = Math.min(h.size, offset + maxLen);
        await sendPacket(
          new SshBufferWriter()
            .writeByte(SSH_FXP_DATA)
            .writeUint32(reqId)
            .writeString(h.buf.subarray(offset, end))
            .toUint8Array(),
        );
        break;
      }

      case SSH_FXP_WRITE: {
        const handleId = r.readString();
        const offset = Number(r.readUint64());
        const data = r.readStringBytes();
        const h = handles.get(handleId);
        if (!h || h.kind !== "file" || !h.writable) {
          await sendStatus(reqId, SSH_FX_PERMISSION_DENIED, "Handle is not writable.");
          break;
        }
        if (h.ignored) {
          await sendStatus(reqId, SSH_FX_OK);
          break;
        }
        const needed = offset + data.byteLength;
        if (needed > MAX_VIRTUAL_FILE_BYTES) {
          await sendStatus(reqId, SSH_FX_FAILURE, `File exceeds ${MAX_VIRTUAL_FILE_BYTES} byte sync limit.`);
          break;
        }
        if (needed > h.buf.byteLength) {
          let nextCap = Math.max(4096, h.buf.byteLength);
          while (nextCap < needed) nextCap *= 2;
          const next = new Uint8Array(new ArrayBuffer(Math.min(nextCap, MAX_VIRTUAL_FILE_BYTES)));
          next.set(h.buf.subarray(0, h.size));
          h.buf = next;
        }
        h.buf.set(data, offset);
        if (needed > h.size) h.size = needed;
        h.dirty = true;
        await sendStatus(reqId, SSH_FX_OK);
        break;
      }

      case SSH_FXP_CLOSE: {
        const handleId = r.readString();
        const h = handles.get(handleId);
        handles.delete(handleId);
        if (h && h.kind === "file" && h.writable && h.dirty && !h.ignored) {
          const finalBytes = new Uint8Array(new ArrayBuffer(h.size));
          finalBytes.set(h.buf.subarray(0, h.size));
          fs.writeFile(h.path, finalBytes);
          trackPrefix(h.path);
        }
        await sendStatus(reqId, SSH_FX_OK);
        break;
      }

      case SSH_FXP_MKDIR: {
        const rawPath = r.readString();
        if (fs.readOnly) {
          await sendStatus(reqId, SSH_FX_PERMISSION_DENIED, "Sync token is read-only.");
          break;
        }
        const rel = fs.resolvePath(rawPath);
        fs.mkdir(rel);
        await sendStatus(reqId, SSH_FX_OK);
        break;
      }

      case SSH_FXP_REMOVE: {
        const rawPath = r.readString();
        if (fs.readOnly) {
          await sendStatus(reqId, SSH_FX_PERMISSION_DENIED, "Sync token is read-only.");
          break;
        }
        const rel = fs.resolvePath(rawPath);
        fs.deleteFile(rel);
        trackPrefix(rel);
        await sendStatus(reqId, SSH_FX_OK);
        break;
      }

      case SSH_FXP_RMDIR: {
        const rawPath = r.readString();
        if (fs.readOnly) {
          await sendStatus(reqId, SSH_FX_PERMISSION_DENIED, "Sync token is read-only.");
          break;
        }
        const rel = fs.resolvePath(rawPath);
        fs.deleteDir(rel);
        trackPrefix(rel);
        await sendStatus(reqId, SSH_FX_OK);
        break;
      }

      case SSH_FXP_RENAME: {
        const oldPath = r.readString();
        const newPath = r.readString();
        if (fs.readOnly) {
          await sendStatus(reqId, SSH_FX_PERMISSION_DENIED, "Sync token is read-only.");
          break;
        }
        try {
          const from = fs.resolvePath(oldPath);
          const to = fs.resolvePath(newPath);
          fs.rename(from, to);
          trackPrefix(from);
          trackPrefix(to);
          await sendStatus(reqId, SSH_FX_OK);
        } catch (err) {
          await sendStatus(reqId, SSH_FX_NO_SUCH_FILE, err instanceof Error ? err.message : String(err));
        }
        break;
      }

      default:
        await sendStatus(reqId, SSH_FX_OP_UNSUPPORTED, `Unsupported SFTP operation ${type}.`);
        break;
    }
  }

  // Flush any unclosed writable handles just in case.
  for (const h of handles.values()) {
    if (h.kind === "file" && h.writable && h.dirty && !h.ignored) {
      const finalBytes = new Uint8Array(new ArrayBuffer(h.size));
      finalBytes.set(h.buf.subarray(0, h.size));
      fs.writeFile(h.path, finalBytes);
      trackPrefix(h.path);
    }
  }
  handles.clear();

  if (fs.hasMutations) {
    const touchedPrefix = touchState.prefix;
    const targetPrefix =
      fs.rootPrefix ||
      (touchedPrefix && (touchedPrefix === "pages" || touchedPrefix.startsWith("pages/")) ? "pages" : "");
    const report = await fs.commit({
      protocol: "sftp",
      dryRun: false,
      prune: false,
      targetPrefix: normalizeVfsPath(targetPrefix),
    });
    if (report.summary) {
      await channel.writeStderr(`${report.summary}\n`);
    }
  }

  return 0;
}

export { joinVfsPath };
