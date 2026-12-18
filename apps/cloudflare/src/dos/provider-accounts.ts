import { FlamingoError, type ResolvedOAuthConfig } from "@flamingo/protocol";
import type { DatabaseKeyring, SealedValue } from "./database-keyring.ts";
import type { ApiOAuthClient, ApiTokens } from "./page-apis.ts";
import { refreshTokens } from "../oauth-tokens.ts";
import { denied } from "./connections.ts";

export const ACCOUNT_TABLES = `
 CREATE TABLE IF NOT EXISTS _provider_db_accounts (
   app TEXT NOT NULL, grant_key TEXT NOT NULL, subject TEXT NOT NULL, label TEXT NOT NULL, tokens TEXT NOT NULL, revision TEXT NOT NULL,
   PRIMARY KEY (app, grant_key)
 );
 CREATE TABLE IF NOT EXISTS _provider_consents (
   grant_key TEXT PRIMARY KEY, app TEXT NOT NULL, scopes TEXT NOT NULL
 );
 CREATE TABLE IF NOT EXISTS _provider_attempts (
   nonce TEXT PRIMARY KEY, app TEXT NOT NULL, grant_key TEXT NOT NULL, revision TEXT, expires INTEGER NOT NULL
 );`;

export interface AccountRequest extends Pick<ResolvedOAuthConfig, "scopeImplications" | "scopesHandledByProvider"> {
  instance?: string;
  /** Only the Worker may request a maintainer's own account for a fixed provider probe. */
  probe?: boolean;
  app: string;
  grant: string;
  scopes: string[];
}
export interface ProviderIdentity {
  subject: string;
  label: string;
}
type AccountRow = { app: string; grant_key: string; subject: string; label: string; tokens: string; revision: string };

type AccountTokens = ApiTokens & { instance?: string };

function covers(tokens: AccountTokens, req: AccountRequest) {
  if (tokens.instance !== req.instance) return false;
  if (req.scopesHandledByProvider) return true;
  const granted = new Set(tokens.scopes);
  for (const scope of tokens.scopes) {
    if (req.scopeImplications && Object.hasOwn(req.scopeImplications, scope)) {
      for (const implied of req.scopeImplications[scope]!) granted.add(implied);
    }
  }
  return req.scopes.every(scope => granted.has(scope));
}

function isTokenFreshOrRefreshable(tokens: AccountTokens): boolean {
  return tokens.expiresAt === null || tokens.expiresAt > Date.now() + 60000 || !!tokens.refreshToken;
}

function accountSealKey(app: string, grantKey: string): string {
  return "account/" + app + "/" + grantKey;
}

export class ProviderAccounts {
  private refreshing = new Map<string, Promise<void>>();
  constructor(private storage: DurableObjectStorage, private keys: DatabaseKeyring) {}

  private read(app: string, grantKey: string): AccountRow | undefined {
    return this.storage.sql
      .exec<AccountRow>(
        "SELECT app, grant_key, subject, label, tokens, revision FROM _provider_db_accounts WHERE app = ? AND grant_key = ?",
        app,
        grantKey,
      )
      .toArray()[0];
  }

  private readForProbe(app: string, grantKey: string): AccountRow[] {
    if (grantKey) {
      const exact = this.read(app, grantKey);
      if (exact) return [exact];
    }
    return this.storage.sql
      .exec<AccountRow>(
        "SELECT app, grant_key, subject, label, tokens, revision FROM _provider_db_accounts WHERE app = ? ORDER BY rowid DESC",
        app,
      )
      .toArray();
  }

  private open(row: AccountRow) {
    return this.keys
      .open("secrets", accountSealKey(row.app, row.grant_key), JSON.parse(row.tokens) as SealedValue)
      .then((data) => JSON.parse(data) as AccountTokens);
  }

  list() {
    const rows = this.storage.sql
      .exec<{ app: string; label: string }>(
        "SELECT app, label FROM _provider_db_accounts ORDER BY app, rowid DESC",
      )
      .toArray();
    const seen = new Set<string>();
    const out: Array<{ app: string; label: string }> = [];
    for (const row of rows) {
      if (seen.has(row.app)) continue;
      seen.add(row.app);
      out.push(row);
    }
    return out;
  }

  disconnect(app: string, grant?: string) {
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      if (grant) {
        sql.exec("DELETE FROM _provider_db_accounts WHERE app = ? AND grant_key = ?", app, grant);
        sql.exec("DELETE FROM _provider_consents WHERE app = ? AND grant_key = ?", app, grant);
        sql.exec("DELETE FROM _provider_attempts WHERE app = ? AND grant_key = ?", app, grant);
      } else {
        sql.exec("DELETE FROM _provider_db_accounts WHERE app = ?", app);
        sql.exec("DELETE FROM _provider_consents WHERE app = ?", app);
        sql.exec("DELETE FROM _provider_attempts WHERE app = ?", app);
      }
    });
  }

  private approved(req: AccountRequest) {
    return this.storage.sql.exec("SELECT 1 FROM _provider_consents WHERE app = ? AND grant_key = ? AND scopes = ?",
      req.app, req.grant, JSON.stringify(req.scopes)).toArray().length > 0;
  }

  private async selectProbeCandidate(req: AccountRequest): Promise<{
    usable?: { row: AccountRow; tokens: AccountTokens };
    fallbackLabel?: string;
  }> {
    let fallbackLabel: string | undefined;
    for (const row of this.readForProbe(req.app, req.grant)) {
      const tokens = await this.open(row);
      if (!covers(tokens, req)) continue;
      if (isTokenFreshOrRefreshable(tokens)) {
        return { usable: { row, tokens } };
      }
      fallbackLabel ??= row.label;
    }
    return { fallbackLabel };
  }

  async status(req: AccountRequest) {
    if (req.probe) {
      const candidate = await this.selectProbeCandidate(req);
      if (candidate.usable) {
        return { label: candidate.usable.row.label, reusable: true, connected: true };
      }
      return { label: candidate.fallbackLabel, reusable: false, connected: false };
    }
    const row = this.read(req.app, req.grant);
    const tokens = row && await this.open(row);
    const usable = tokens && covers(tokens, req) && isTokenFreshOrRefreshable(tokens);
    return {
      label: tokens?.instance === req.instance ? row?.label : undefined,
      reusable: !!usable,
      connected: !!usable && this.approved(req),
    };
  }

  begin(req: AccountRequest) {
    const nonce = crypto.randomUUID();
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      sql.exec("DELETE FROM _provider_attempts WHERE expires <= ?", Date.now());
      sql.exec("INSERT INTO _provider_attempts VALUES (?, ?, ?, ?, ?)",
        nonce, req.app, req.grant, this.read(req.app, req.grant)?.revision ?? null, Date.now() + 600000);
    });
    return nonce;
  }

  cancel(nonce: string) {
    this.storage.sql.exec("DELETE FROM _provider_attempts WHERE nonce = ?", nonce);
  }

  check({ app, grant }: AccountRequest, nonce: string) {
    const attempt = this.storage.sql.exec<{ revision: string | null }>(
      "SELECT revision FROM _provider_attempts WHERE nonce = ? AND app = ? AND grant_key = ? AND expires > ?",
      nonce, app, grant, Date.now()).toArray()[0];
    if (!attempt || attempt.revision !== (this.read(app, grant)?.revision ?? null)) {
      denied("This approval expired or the account changed. Start again.");
    }
  }

  async approve(req: AccountRequest, nonce: string, fresh?: { identity: ProviderIdentity; tokens: ApiTokens }) {
    const { app, grant, scopes } = req;
    const tokens = fresh && { ...fresh.tokens, instance: req.instance };
    if (tokens && !covers(tokens, req)) denied("The provider did not grant all requested scopes.");
    if (!fresh && !(await this.status(req)).reusable) denied("Authorize this account with the provider first.");
    const sealed = fresh && await this.keys.seal("secrets", accountSealKey(app, grant), JSON.stringify(tokens));
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      this.check(req, nonce);
      this.cancel(nonce);
      if (fresh) {
        sql.exec(
          "INSERT OR REPLACE INTO _provider_db_accounts (app, grant_key, subject, label, tokens, revision) VALUES (?, ?, ?, ?, ?, ?)",
          app, grant, fresh.identity.subject, fresh.identity.label, JSON.stringify(sealed), crypto.randomUUID(),
        );
        sql.exec(
          "DELETE FROM _provider_db_accounts WHERE app = ? AND grant_key != ? AND grant_key NOT IN (SELECT grant_key FROM _provider_consents WHERE app = ?)",
          app, grant, app,
        );
      }
      sql.exec("INSERT OR REPLACE INTO _provider_consents VALUES (?, ?, ?)", grant, app, JSON.stringify(scopes));
    });
  }

  async access(req: AccountRequest, client: ApiOAuthClient) {
    const authorized = () => req.probe || this.approved(req);
    for (let attempt = 0; attempt < 2; attempt++) {
      let row: AccountRow | undefined;
      let tokens: AccountTokens | undefined;
      if (req.probe) {
        const candidate = await this.selectProbeCandidate(req);
        if (candidate.usable) {
          row = candidate.usable.row;
          tokens = candidate.usable.tokens;
        }
      } else {
        row = this.read(req.app, req.grant);
        if (row) tokens = await this.open(row);
      }
      if (!row || !tokens || !authorized()) break;
      if (!covers(tokens, req) || row.revision !== this.read(row.app, row.grant_key)?.revision || !authorized()) continue;
      if (tokens.expiresAt === null || tokens.expiresAt > Date.now() + 60000) return tokens.accessToken;
      if (!tokens.refreshToken || attempt > 0) break;
      let pending = this.refreshing.get(row.revision);
      if (!pending) {
        const targetRow = row;
        const targetTokens = tokens;
        pending = this.refresh(targetRow, client, targetTokens)
          .finally(() => this.refreshing.delete(targetRow.revision));
        this.refreshing.set(row.revision, pending);
      }
      await pending;
    }
    throw new FlamingoError("API_NOT_CONNECTED", "Connect your account to this database first.");
  }

  private async refresh(row: AccountRow, client: ApiOAuthClient, tokens: AccountTokens) {
    const updated = await refreshTokens(client, tokens.refreshToken!, tokens.scopes);
    const sealed = await this.keys.seal(
      "secrets",
      accountSealKey(row.app, row.grant_key),
      JSON.stringify({ ...updated, instance: tokens.instance }),
    );
    this.storage.sql.exec(
      "UPDATE _provider_db_accounts SET tokens = ?, revision = ? WHERE app = ? AND grant_key = ? AND revision = ?",
      JSON.stringify(sealed), crypto.randomUUID(), row.app, row.grant_key, row.revision,
    );
  }
}
