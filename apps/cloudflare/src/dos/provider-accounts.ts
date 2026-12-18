import { FlamingoError, type ResolvedOAuthConfig } from "@flamingo/protocol";
import type { DatabaseKeyring, SealedValue } from "./database-keyring.ts";
import type { ApiOAuthClient, ApiTokens } from "./page-apis.ts";
import { refreshTokens } from "../oauth-tokens.ts";
import { denied } from "./connections.ts";

export const ACCOUNT_TABLES = `
 CREATE TABLE IF NOT EXISTS _provider_accounts (
   app TEXT PRIMARY KEY, subject TEXT NOT NULL, label TEXT NOT NULL, tokens TEXT NOT NULL, revision TEXT NOT NULL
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
type AccountRow = { subject: string; label: string; tokens: string; revision: string };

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

export class ProviderAccounts {
  private refreshing = new Map<string, Promise<void>>();
  constructor(private storage: DurableObjectStorage, private keys: DatabaseKeyring) {}

  private read(app: string) {
    return this.storage.sql.exec<AccountRow>("SELECT * FROM _provider_accounts WHERE app = ?", app).toArray()[0];
  }

  private open(app: string, row: AccountRow) {
    return this.keys.open("secrets", "account/" + app, JSON.parse(row.tokens) as SealedValue)
      .then((data) => JSON.parse(data) as AccountTokens);
  }

  list() {
    return this.storage.sql.exec<{ app: string; label: string }>("SELECT app, label FROM _provider_accounts ORDER BY app").toArray();
  }

  disconnect(app: string, grant?: string) {
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      if (grant) {
        sql.exec("DELETE FROM _provider_consents WHERE app = ? AND grant_key = ?", app, grant);
        sql.exec("DELETE FROM _provider_attempts WHERE app = ? AND grant_key = ?", app, grant);
      } else {
        sql.exec("DELETE FROM _provider_consents WHERE app = ?", app);
        sql.exec("DELETE FROM _provider_attempts WHERE app = ?", app);
        sql.exec("DELETE FROM _provider_accounts WHERE app = ?", app);
      }
    });
  }

  private approved(req: AccountRequest) {
    return this.storage.sql.exec("SELECT 1 FROM _provider_consents WHERE app = ? AND grant_key = ? AND scopes = ?",
      req.app, req.grant, JSON.stringify(req.scopes)).toArray().length > 0;
  }

  async status(req: AccountRequest) {
    const row = this.read(req.app);
    const tokens = row && await this.open(req.app, row);
    const usable = tokens && covers(tokens, req) &&
      (tokens.expiresAt === null || tokens.expiresAt > Date.now() + 60000 || !!tokens.refreshToken);
    return { label: tokens?.instance === req.instance ? row?.label : undefined, reusable: !!usable, connected: !!usable && this.approved(req) };
  }

  begin(req: AccountRequest) {
    const nonce = crypto.randomUUID();
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      sql.exec("DELETE FROM _provider_attempts WHERE expires <= ?", Date.now());
      sql.exec("INSERT INTO _provider_attempts VALUES (?, ?, ?, ?, ?)",
        nonce, req.app, req.grant, this.read(req.app)?.revision ?? null, Date.now() + 600000);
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
    if (!attempt || attempt.revision !== (this.read(app)?.revision ?? null)) {
      denied("This approval expired or the account changed. Start again.");
    }
  }

  async approve(req: AccountRequest, nonce: string, fresh?: { identity: ProviderIdentity; tokens: ApiTokens }) {
    const { app, grant, scopes } = req;
    const row = this.read(app);
    if (fresh && row && fresh.identity.subject !== row.subject && (await this.open(app, row)).instance === req.instance) {
      denied("This is a different provider account. Disconnect the existing account in Connections first.");
    }
    const tokens = fresh && { ...fresh.tokens, instance: req.instance };
    if (tokens && !covers(tokens, req)) denied("The provider did not grant all requested scopes.");
    if (!fresh && !(await this.status(req)).reusable) denied("Authorize this account with the provider first.");
    const sealed = fresh && await this.keys.seal("secrets", "account/" + app, JSON.stringify(tokens));
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      this.check(req, nonce);
      this.cancel(nonce);
      if (fresh) {
        sql.exec("INSERT OR REPLACE INTO _provider_accounts VALUES (?, ?, ?, ?, ?)",
          app, fresh.identity.subject, fresh.identity.label, JSON.stringify(sealed), crypto.randomUUID());
      }
      sql.exec("INSERT OR REPLACE INTO _provider_consents VALUES (?, ?, ?)", grant, app, JSON.stringify(scopes));
    });
  }

  async access(req: AccountRequest, client: ApiOAuthClient) {
    const authorized = () => req.probe || this.approved(req);
    for (let attempt = 0; attempt < 2; attempt++) {
      const row = this.read(req.app);
      if (!row || !authorized()) break;
      const tokens = await this.open(req.app, row);
      if (!covers(tokens, req) || row.revision !== this.read(req.app)?.revision || !authorized()) continue;
      if (tokens.expiresAt === null || tokens.expiresAt > Date.now() + 60000) return tokens.accessToken;
      if (!tokens.refreshToken || attempt > 0) break;
      let pending = this.refreshing.get(row.revision);
      if (!pending) {
        pending = this.refresh(req.app, row, client, tokens)
          .finally(() => this.refreshing.delete(row.revision));
        this.refreshing.set(row.revision, pending);
      }
      await pending;
    }
    throw new FlamingoError("API_NOT_CONNECTED", "Connect your account to this database first.");
  }

  private async refresh(app: string, row: AccountRow, client: ApiOAuthClient, tokens: AccountTokens) {
    const updated = await refreshTokens(client, tokens.refreshToken!, tokens.scopes);
    const sealed = await this.keys.seal("secrets", "account/" + app, JSON.stringify({ ...updated, instance: tokens.instance }));
    this.storage.sql.exec("UPDATE _provider_accounts SET tokens = ?, revision = ? WHERE app = ? AND revision = ?",
      JSON.stringify(sealed), crypto.randomUUID(), app, row.revision);
  }
}
