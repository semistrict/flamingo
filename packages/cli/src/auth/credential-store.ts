import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { StoredOAuthClientInformation, StoredOAuthTokens } from "@modelcontextprotocol/client";

/** Metadata stored locally for an unclaimed temporary ("burner") workspace created via `flamingo login --temporary`. */
export interface TemporaryAccountMetadata {
  claimUrl: string;
  expiresAt: string;
  bouncerOrgId?: string;
  issuer: string;
  clientId: string;
}

/** What `flamingo login` keeps for one server. */
export interface ServerCredentials {
  /** The CLI's OAuth client registration with the server's authorization server. */
  client?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  /** Present when credentials were created via `flamingo login --temporary` and not yet seen as claimed. */
  temporary?: TemporaryAccountMetadata;
}

interface CredentialsFile {
  version: 1;
  /** Keyed by MCP endpoint URL. */
  servers: Record<string, ServerCredentials>;
}

/** Where the CLI keeps its files: `$FLAMINGO_CONFIG_DIR`, else `$XDG_CONFIG_HOME/flamingo`, else `~/.config/flamingo`. */
export function configDir(env: Record<string, string | undefined>): string {
  if (env.FLAMINGO_CONFIG_DIR) return env.FLAMINGO_CONFIG_DIR;
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "flamingo");
}

/** OAuth credentials per server in `credentials.json` (owner read/write only). */
export class CredentialStore {
  readonly path: string;

  constructor(dir: string) {
    this.path = join(dir, "credentials.json");
  }

  private async load(): Promise<CredentialsFile> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, servers: {} };
      throw err;
    }
    const file = JSON.parse(text) as Partial<CredentialsFile>;
    return { version: 1, servers: file.servers ?? {} };
  }

  async get(server: string): Promise<ServerCredentials> {
    return (await this.load()).servers[server] ?? {};
  }

  /** Apply `change` to one server's credentials and write the file atomically. */
  async update(server: string, change: (current: ServerCredentials) => ServerCredentials): Promise<void> {
    const file = await this.load();
    const next = change(file.servers[server] ?? {});
    if (next.client || next.tokens) file.servers[server] = next;
    else delete file.servers[server];
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, this.path);
  }

  async remove(server: string): Promise<void> {
    await this.update(server, () => ({}));
  }
}
