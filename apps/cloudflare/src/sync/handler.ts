import {
  deriveSshHostKey,
  runRsyncCommand,
  runScpCommand,
  runSftpSubsystem,
  serveSshConnection,
  VirtualSyncFs,
} from "@flamingo/core/ssh";
import { hasScope } from "@flamingo/protocol";
import { assertDatabaseGrant } from "../auth.ts";
import type { Env } from "../env.ts";
import { assertDatabaseOwner } from "../templates.ts";
import { commitVirtualProjectSync, loadDatabaseVirtualFiles } from "./project-sync.ts";
import { readSyncToken } from "./token.ts";

/**
 * Inbound TCP `connect(socket)` handler for Flamingo project & pages sync.
 *
 * Speaks minimal SSH2 (`curve25519-sha256` / `ecdh-sha2-nistp256`, `ssh-ed25519`,
 * `aes256-gcm@openssh.com`) directly inside the Worker, authenticating callers via
 * short-lived sealed sync tokens carried in the SSH username, and tunneling `rsync --server`,
 * SFTP v3 (`scp -r` / `sftp`), and legacy `scp -O -r` straight against `DatabaseDO` + R2.
 */
export async function handleInboundSyncSocket(
  socket: Socket,
  env: Env,
  _ctx?: ExecutionContext,
): Promise<void> {
  if (!env.SESSION_SECRET) {
    await socket.close().catch(() => undefined);
    return;
  }

  const hostKey = await deriveSshHostKey(env.SESSION_SECRET);

  try {
    await serveSshConnection(socket, {
      hostKey,
      authenticate: async (username) => {
        const verified = await readSyncToken(env, username);
        if (!verified) {
          return {
            ok: false,
            banner: "Invalid or expired Flamingo sync token. Mint a fresh one with the project_sync MCP tool.",
          };
        }

        try {
          assertDatabaseGrant(verified.auth, verified.databaseId);
          if (verified.mode === "readwrite") {
            if (!hasScope(verified.auth, "db:manage")) {
              return { ok: false, banner: "Flamingo sync token lacks required db:manage scope." };
            }
            await assertDatabaseOwner(env, verified.auth, verified.databaseId);
          } else if (!hasScope(verified.auth, "data:read")) {
            return { ok: false, banner: "Flamingo sync token lacks required data:read scope." };
          }
        } catch (err) {
          return {
            ok: false,
            banner: err instanceof Error ? err.message : "Database access denied for sync token.",
          };
        }

        const files = await loadDatabaseVirtualFiles(env, verified.auth, verified.databaseId, verified.scope);
        const fs = new VirtualSyncFs({
          files,
          readOnly: verified.mode === "readonly",
          rootPrefix: verified.scope === "pages" ? "pages" : "",
          commit: (commitOpts) =>
            commitVirtualProjectSync(env, verified.auth, verified.databaseId, verified.scope, commitOpts),
        });
        return { ok: true, session: { fs } };
      },
      onExec: async ({ fs }, command, channel) => {
        const trimmed = command.trim();
        if (trimmed === "rsync" || trimmed.startsWith("rsync ")) {
          return runRsyncCommand(fs, trimmed, channel);
        }
        if (trimmed === "scp" || trimmed.startsWith("scp ")) {
          return runScpCommand(fs, trimmed, channel);
        }
        await channel.writeStderr(
          `Flamingo inbound sync only accepts rsync, scp, and sftp (received: ${trimmed}).\n`,
        );
        return 1;
      },
      onSubsystem: async ({ fs }, subsystem, channel) => {
        if (subsystem === "sftp") {
          return runSftpSubsystem(fs, channel);
        }
        await channel.writeStderr(`Unsupported SSH subsystem '${subsystem}' (only 'sftp' is supported).\n`);
        return 1;
      },
    });
  } finally {
    await socket.close().catch(() => undefined);
  }
}
