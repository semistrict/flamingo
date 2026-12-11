import { utf8Bytes } from "../encoding.ts";
import type { SshChannel } from "./server.ts";
import { joinVfsPath, normalizeVfsPath, type VirtualSyncFs } from "./vfs.ts";
import { AsyncByteReader } from "./wire.ts";

/**
 * Legacy SCP (`scp -O -r`) sink (`-t`) and source (`-f`) handler over an SSH2 `exec` channel.
 * Modern OpenSSH `scp` defaults to SFTP (handled by `sftp.ts`), while `scp -O` uses this protocol.
 */

const ACK = new Uint8Array([0]);

function splitShellArgs(cmd: string): string[] {
  const args: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < cmd.length) {
        cur += cmd[++i]!;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "\\" && i + 1 < cmd.length) {
      cur += cmd[++i]!;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0) {
        args.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) args.push(cur);
  return args;
}

export async function runScpCommand(fs: VirtualSyncFs, command: string, channel: SshChannel): Promise<number> {
  const argv = splitShellArgs(command);
  let mode: "sink" | "source" | null = null;
  let recursive = false;
  let targetArg = "";
  let afterDashDash = false;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!afterDashDash && arg === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && arg.startsWith("-")) {
      if (arg.includes("t")) mode = "sink";
      if (arg.includes("f")) mode = "source";
      if (arg.includes("r")) recursive = true;
      continue;
    }
    targetArg = arg;
  }

  const targetPath = fs.resolvePath(targetArg || "/");
  const reader = new AsyncByteReader(channel.stdin);

  if (mode === "sink") {
    if (fs.readOnly) {
      await channel.writeStdout(utf8Bytes("\x01Sync token is read-only.\n"));
      return 1;
    }
    const baseIsDir = targetPath === "" || fs.stat(targetPath)?.kind === "dir" || targetArg.endsWith("/") || recursive;
    const dirStack: string[] = [baseIsDir ? targetPath : ""];
    await channel.writeStdout(ACK);

    while (true) {
      const first = await reader.readExactOrEof(1);
      if (!first) break;
      const code = String.fromCharCode(first[0]!);
      if (code === "T") {
        await reader.readLine(256);
        await channel.writeStdout(ACK);
        continue;
      }
      if (code === "E") {
        await reader.readLine(64);
        if (dirStack.length > 1) dirStack.pop();
        await channel.writeStdout(ACK);
        continue;
      }
      if (code === "D") {
        const line = await reader.readLine(1024);
        const parts = line.split(" ");
        const dirName = parts.slice(2).join(" ");
        const curDir = dirStack[dirStack.length - 1] ?? "";
        const nextDir = dirName === "." ? curDir : joinVfsPath(curDir, dirName);
        fs.mkdir(nextDir);
        dirStack.push(nextDir);
        await channel.writeStdout(ACK);
        continue;
      }
      if (code === "C") {
        const line = await reader.readLine(1024);
        const firstSpace = line.indexOf(" ");
        const secondSpace = line.indexOf(" ", firstSpace + 1);
        if (firstSpace < 0 || secondSpace < 0) {
          await channel.writeStdout(utf8Bytes("\x01Malformed SCP file header.\n"));
          return 1;
        }
        const size = Number(line.slice(firstSpace + 1, secondSpace));
        const name = line.slice(secondSpace + 1);
        await channel.writeStdout(ACK);
        const bytes = await reader.readExact(size);
        const status = await reader.readExact(1);
        if (status[0] !== 0) {
          await channel.writeStdout(utf8Bytes("\x01Transfer aborted by client.\n"));
          return 1;
        }
        const dest = baseIsDir ? joinVfsPath(dirStack[dirStack.length - 1] ?? "", name) : targetPath;
        fs.writeFile(dest, bytes);
        await channel.writeStdout(ACK);
        continue;
      }
      if (code === "\x01" || code === "\x02") {
        await reader.readLine(1024).catch(() => "");
        return 1;
      }
      await channel.writeStdout(utf8Bytes(`\x01Unexpected SCP directive: ${code}\n`));
      return 1;
    }

    if (fs.hasMutations) {
      const targetPrefix =
        fs.rootPrefix ||
        (targetPath === "pages" || targetPath.startsWith("pages/") ? "pages" : "");
      const report = await fs.commit({
        protocol: "scp",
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

  if (mode === "source") {
    const waitAck = async (): Promise<void> => {
      const b = await reader.readExact(1);
      if (b[0] !== 0) {
        const msg = await reader.readLine(1024).catch(() => "");
        throw new Error(`SCP client rejected data: ${msg}`);
      }
    };

    const sendFile = async (name: string, bytes: Uint8Array): Promise<void> => {
      await channel.writeStdout(utf8Bytes(`C0644 ${bytes.byteLength} ${name}\n`));
      await waitAck();
      if (bytes.byteLength > 0) await channel.writeStdout(bytes);
      await channel.writeStdout(ACK);
      await waitAck();
    };

    const sendDir = async (dirPath: string): Promise<void> => {
      for (const entry of fs.listDir(dirPath)) {
        const childPath = joinVfsPath(dirPath, entry.name);
        if (entry.kind === "dir") {
          if (!recursive) continue;
          await channel.writeStdout(utf8Bytes(`D0755 0 ${entry.name}\n`));
          await waitAck();
          await sendDir(childPath);
          await channel.writeStdout(utf8Bytes("E\n"));
          await waitAck();
        } else {
          const file = fs.getFile(childPath);
          if (file) await sendFile(entry.name, file.bytes);
        }
      }
    };

    await waitAck();
    const st = fs.stat(targetPath);
    if (!st) {
      await channel.writeStdout(utf8Bytes(`\x01No such file or directory: ${targetArg}\n`));
      return 1;
    }
    if (st.kind === "file") {
      const file = fs.getFile(targetPath)!;
      const base = targetPath.slice(targetPath.lastIndexOf("/") + 1);
      await sendFile(base, file.bytes);
    } else {
      await sendDir(targetPath);
    }
    return 0;
  }

  await channel.writeStderr("Unsupported scp invocation (expected -t or -f).\n");
  return 1;
}
