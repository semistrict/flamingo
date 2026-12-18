import {
  createId,
  FlamingoError,
  hasScope,
  isGenericAgentDisplayName,
  slugifyMentionHandle,
  type ActorAgentContext,
  type AgentSessionInfo,
  type AgentSessionRecord,
  type AuthContext,
  type CreateSessionInput,
  type DatabaseAgentInfo,
  type UsageMetric,
  type ViewAction,
} from "@flamingo/protocol";
import { generateEd25519Keypair, isDatabaseOwner } from "@flamingo/core";
import type { ColumnCodec, DataCodec } from "./data-codec.ts";
import type { DatabaseKeyMaterial, SessionKeyColumns } from "./database-key-material.ts";
import { isAuthExpired } from "./live-socket-auth.ts";
import type { PageViews } from "./page-views.ts";
import { SESSION_THREADS_SQL, SessionThreads } from "./session-threads.ts";

export const SESSIONS_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _db_agents (
    agent_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    handle TEXT NOT NULL,
    kind TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS _sessions (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    participants_json TEXT NOT NULL,
    status TEXT NOT NULL,
    metadata_json TEXT NOT NULL,
    public_key_jwk TEXT NOT NULL,
    private_key_jwk TEXT NOT NULL,
    private_key_sealed TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  ${SESSION_THREADS_SQL}
`;

export interface DatabaseSessionsMeta {
  orgId: string;
  databaseId: string;
}

export interface RecentSessionSummary {
  id: string;
  agentId: string;
  status: string;
  participants: string[];
  createdAt: string;
}

export interface SessionSigningRow extends SessionKeyColumns {
  id: string;
  agentId: string;
  participants: string[];
  status: string;
}

export interface DatabaseSessionsDependencies {
  /** Durable Object SQLite & transaction primitives only (never full ctx or DatabaseDO). */
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  /** Data codec for `_sessions.metadata_json` (reads plain text and legacy sealed BLOBs). */
  codec: Pick<DataCodec, "column">;
  /** Key material sub-store for sealing new session signing keys. */
  keyMaterial: Pick<DatabaseKeyMaterial, "sealSessionKey">;
  /** Page views sub-store for session-gated view invitations, listing, control, and teardown. */
  views: Pick<PageViews, "invite" | "list" | "request" | "end">;
  /** Narrow DatabaseDO auth, quota, and metering callbacks. */
  assertOrg(auth: AuthContext): DatabaseSessionsMeta;
  assertOwner(auth: AuthContext, action: string): AuthContext;
  hydrateAuth(auth: AuthContext): AuthContext;
  ensureQuota(meta: DatabaseSessionsMeta, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
}

/**
 * First-class AgentSessions (0..N humans), thread-bound sessions, session-gated view helpers,
 * and active database agents (`_db_agents`) sub-store for `DatabaseDO`.
 */
export class DatabaseSessionsStore {
  private readonly threads: SessionThreads;
  private readonly sessionMetadata: ColumnCodec;

  constructor(private readonly deps: DatabaseSessionsDependencies) {
    this.threads = new SessionThreads(deps.sql);
    this.sessionMetadata = deps.codec.column("_sessions", "metadata_json");
  }

  /** Delete all session, thread, and active-agent rows when purging the database. */
  purgeSync(): void {
    this.deps.sql.exec(`
      DELETE FROM _session_threads;
      DELETE FROM _sessions;
      DELETE FROM _db_agents;
    `);
  }

  /* ----------------------------- Active Agents (`_db_agents`) ----------------------------- */

  upsertAgentSync(agent: ActorAgentContext, nowIso = new Date().toISOString()): void {
    const cleanName = agent.name.trim().slice(0, 80);
    if (isGenericAgentDisplayName(cleanName)) return;
    const handle = slugifyMentionHandle(agent.handle || cleanName);
    this.deps.sql.exec(
      `INSERT INTO _db_agents (agent_id, name, handle, kind, last_seen_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         name = excluded.name,
         handle = excluded.handle,
         kind = excluded.kind,
         last_seen_at = excluded.last_seen_at`,
      agent.id,
      cleanName,
      handle,
      agent.kind,
      nowIso,
    );
  }

  touchAgentFromAuthSync(auth: AuthContext, nowIso = new Date().toISOString()): void {
    if (auth.actorAgent) {
      this.upsertAgentSync(auth.actorAgent, nowIso);
      return;
    }
    if (auth.agent) {
      const name =
        (typeof auth.agent.name === "string" && auth.agent.name.trim()) ||
        (typeof auth.claims.agent_name === "string" && auth.claims.agent_name.trim()) ||
        auth.agent.id;
      this.upsertAgentSync(
        {
          id: auth.agent.id,
          name,
          handle: auth.agent.handle || slugifyMentionHandle(name),
          kind: auth.agent.kind,
        },
        nowIso,
      );
    }
  }

  listAgentsSync(): DatabaseAgentInfo[] {
    return this.deps.sql
      .exec<{
        agent_id: string;
        name: string;
        handle: string;
        kind: string;
        last_seen_at: string;
      }>("SELECT agent_id, name, handle, kind, last_seen_at FROM _db_agents ORDER BY last_seen_at DESC LIMIT 25")
      .toArray()
      .filter((r) => !isGenericAgentDisplayName(r.name))
      .map((r) => ({
        id: r.agent_id,
        name: r.name,
        handle: r.handle,
        kind: r.kind === "coding" ? "coding" : "runtime",
        lastSeenAt: r.last_seen_at,
      }));
  }

  async touchAgent(auth: AuthContext): Promise<{ recorded: boolean }> {
    this.deps.assertOrg(auth);
    if (!auth.actorAgent && !auth.agent) return { recorded: false };
    this.touchAgentFromAuthSync(auth);
    return { recorded: true };
  }

  async listActors(auth: AuthContext): Promise<DatabaseAgentInfo[]> {
    this.deps.assertOrg(auth);
    return this.listAgentsSync();
  }

  /* ----------------------------- Session Lookup & Inspection ----------------------------- */

  /**
   * Re-resolve an AgentSession binding against `_sessions`: owners and org admins keep any
   * existing session; everyone else only an active one they are still the agent or a participant
   * of, so rules reading `request.auth.token.flamingo.session` stop admitting removed participants.
   */
  currentSessionSync(auth: AuthContext): AuthContext["session"] {
    if (!auth.session) return null;
    const live = this.getSessionSync(auth.session.id);
    if (!live || (live.status !== "active" && this.threads.registered(live.id))) return null;
    const member = auth.uid !== null && (auth.uid === live.agentId || live.participants.includes(auth.uid));
    if (!isDatabaseOwner(auth) && !(member && live.status === "active")) return null;
    return { id: live.id, agentId: live.agentId, participants: live.participants, status: live.status };
  }

  getSessionSync(sessionId: string): AgentSessionRecord | null {
    const row = this.deps.sql
      .exec<{
        id: string;
        agent_id: string;
        participants_json: string;
        status: string;
        metadata_json: SqlStorageValue;
        public_key_jwk: string;
        created_at: string;
        updated_at: string;
      }>(
        "SELECT id, agent_id, participants_json, status, metadata_json, public_key_jwk, created_at, updated_at FROM _sessions WHERE id = ?",
        sessionId,
      )
      .toArray()[0];
    if (!row) return null;
    return {
      id: row.id,
      agentId: row.agent_id,
      participants: JSON.parse(row.participants_json) as string[],
      status: row.status as AgentSessionRecord["status"],
      metadata: this.sessionMetadata.decodeJson<Record<string, unknown>>(row.id, row.metadata_json) ?? {},
      publicKeyJwk: JSON.parse(row.public_key_jwk) as Record<string, unknown>,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** Session public key for verifying cryptographic `$identity` values. */
  getSessionPublicKeySync(sessionId: string): JsonWebKey | null {
    const ses = this.deps.sql
      .exec<{ public_key_jwk: string }>("SELECT public_key_jwk FROM _sessions WHERE id = ?", sessionId)
      .toArray()[0];
    return ses ? (JSON.parse(ses.public_key_jwk) as JsonWebKey) : null;
  }

  /** Session signing row for minting cryptographic `$identity` values. */
  getSessionSigningRowSync(sessionId: string): SessionSigningRow | null {
    const row = this.deps.sql
      .exec<{
        id: string;
        agent_id: string;
        participants_json: string;
        status: string;
        private_key_jwk: string;
        private_key_sealed: string | null;
      }>(
        "SELECT id, agent_id, participants_json, status, private_key_jwk, private_key_sealed FROM _sessions WHERE id = ?",
        sessionId,
      )
      .toArray()[0];
    if (!row) return null;
    return {
      id: row.id,
      agentId: row.agent_id,
      participants: JSON.parse(row.participants_json) as string[],
      status: row.status,
      private_key_jwk: row.private_key_jwk,
      private_key_sealed: row.private_key_sealed,
    };
  }

  /** Recent sessions for the owner inspector overview. */
  listRecentSessionsSync(limit = 30): RecentSessionSummary[] {
    return this.deps.sql
      .exec<{
        id: string;
        agent_id: string;
        status: string;
        participants_json: string;
        created_at: string;
      }>(
        "SELECT id, agent_id, status, participants_json, created_at FROM _sessions ORDER BY created_at DESC LIMIT ?",
        limit,
      )
      .toArray()
      .map((s) => ({
        id: s.id,
        agentId: s.agent_id,
        status: s.status,
        participants: JSON.parse(s.participants_json) as string[],
        createdAt: s.created_at,
      }));
  }

  /* ----------------------------- Thread-Bound Agent Sessions & Views ----------------------------- */

  private threadAccess(auth: AuthContext): AuthContext {
    this.deps.assertOrg(auth);
    if (isAuthExpired(auth)) {
      throw new FlamingoError("TOKEN_EXPIRED", "Sign in again to access this session.");
    }
    if (!hasScope(auth, "sessions:write")) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Session access requires sessions:write.");
    }
    return this.deps.hydrateAuth({ ...auth, session: null });
  }

  /** Called after a command has resolved its database, including for ordinary record operations. */
  async threadSession(auth: AuthContext, thread: string): Promise<AuthContext["session"]> {
    this.deps.assertOrg(auth);
    return this.threads.current(auth, thread)?.session ?? null;
  }

  async threadStatus(auth: AuthContext, thread: string): Promise<AgentSessionInfo | null> {
    this.threadAccess(auth);
    return this.threads.current(auth, thread)?.info ?? null;
  }

  async startThread(auth: AuthContext, thread: string, name?: string): Promise<AgentSessionInfo> {
    this.threadAccess(auth);
    const existing = this.threads.current(auth, thread);
    if (existing) return existing.info;
    const display = auth.actorAgent?.name || auth.agent?.name;
    const agent = display && !isGenericAgentDisplayName(display) ? display.slice(0, 160) : "Agent";
    const insert = await this.prepareSession({ agentId: auth.uid!, participants: [], metadata: {} });
    await this.deps.ensureQuota(this.deps.assertOrg(auth), 1);
    return this.deps.transactionSync(() => {
      // Key generation yields. A concurrent start may have won in the meantime.
      const winner = this.threads.current(auth, thread);
      if (winner) return winner.info;
      const session = insert();
      const { id, createdAt, updatedAt } = session;
      const info: AgentSessionInfo = { id, name: name ?? agent, agent, createdAt, updatedAt, status: "active" };
      this.threads.register(auth, thread, info);
      this.deps.chargeUsageSync({ ...auth, session }, "op.write", 1);
      return info;
    });
  }

  private viewingSession(auth: AuthContext, control = false) {
    const caller = this.threadAccess(auth);
    if (control) {
      if (!hasScope(caller, "data:write")) throw new FlamingoError("FORBIDDEN_SCOPE", "Page control requires data:write.");
      this.deps.assertOwner(caller, "control a hosted page");
    }
    if (!hasScope(auth, "data:read")) throw new FlamingoError("FORBIDDEN_SCOPE", "Viewing requires data:read.");
    const session = this.currentSessionSync(auth);
    if (!session || session.agentId !== auth.uid || !this.threads.registered(session.id)) {
      throw new FlamingoError("SESSION_FORBIDDEN", "Start an agent session in this database first.");
    }
    return session;
  }

  async inviteView(auth: AuthContext, route: string, name?: string, control = false) {
    const session = this.viewingSession(auth, control);
    return this.deps.transactionSync(() => this.deps.views.invite(session.id, route, name, control));
  }

  async listViews(auth: AuthContext) {
    return this.deps.views.list(this.viewingSession(auth).id);
  }

  async directView(auth: AuthContext, name: string | undefined, request: ViewAction) {
    const control = request.action === "click" || request.action === "eval";
    return this.deps.views.request(this.viewingSession(auth, control).id, name, request);
  }

  async listAgentSessions(auth: AuthContext): Promise<AgentSessionInfo[]> {
    return this.threads.list(this.threadAccess(auth));
  }

  async endThread(auth: AuthContext, thread: string): Promise<{ ended: boolean }> {
    this.threadAccess(auth);
    return this.deps.transactionSync(() => {
      const current = this.threads.current(auth, thread);
      if (!current || current.session.id !== auth.session?.id) {
        throw new FlamingoError("NOT_FOUND", "No active session for this thread.", {
          hint: "Run 'flamingo session start' in this database.",
        });
      }
      this.closeSessionSync(this.managedSession(auth, current.session.id));
      return { ended: true };
    });
  }

  /* ----------------------------- First-Class Agent Sessions (0..N Humans) ----------------------------- */

  async createSession(auth: AuthContext, input: CreateSessionInput): Promise<AgentSessionRecord> {
    this.deps.assertOrg(auth);
    const insert = await this.prepareSession(input);
    return insert();
  }

  private async prepareSession(input: CreateSessionInput): Promise<() => AgentSessionRecord> {
    const id = input.id ?? createId("session");
    const now = new Date().toISOString();
    const participants = [...new Set(input.participants ?? [])];
    const metadata = input.metadata ?? {};
    const keypair = await generateEd25519Keypair();
    const privateKeySealed = await this.deps.keyMaterial.sealSessionKey(id, keypair.privateKeyJwk);

    return () => {
      this.deps.sql.exec(
        `INSERT INTO _sessions (id, agent_id, participants_json, status, metadata_json, public_key_jwk, private_key_jwk, private_key_sealed, created_at, updated_at)
         VALUES (?, ?, ?, 'active', ?, ?, '', ?, ?, ?)`,
        id,
        input.agentId,
        JSON.stringify(participants),
        this.sessionMetadata.encodeJson(id, metadata),
        JSON.stringify(keypair.publicKeyJwk),
        privateKeySealed,
        now,
        now,
      );

      return {
        id,
        agentId: input.agentId,
        participants,
        status: "active",
        metadata,
        publicKeyJwk: keypair.publicKeyJwk as Record<string, unknown>,
        createdAt: now,
        updatedAt: now,
      };
    };
  }

  async getSession(auth: AuthContext, sessionId: string): Promise<AgentSessionRecord> {
    this.deps.assertOrg(auth);
    const ses = this.getSessionSync(sessionId);
    if (!ses) throw new FlamingoError("NOT_FOUND", `AgentSession '${sessionId}' not found.`);
    return ses;
  }

  async resolveSessionForCaller(
    sessionId: string,
    callerUid: string | null,
    isAdmin: boolean,
  ): Promise<Pick<AgentSessionRecord, "id" | "agentId" | "participants" | "status">> {
    const ses = this.getSessionSync(sessionId);
    if (!ses) {
      throw new FlamingoError("NOT_FOUND", `AgentSession '${sessionId}' not found.`);
    }
    const allowed =
      isAdmin ||
      (callerUid !== null &&
        (callerUid === ses.agentId || ses.participants.includes(callerUid)));
    if (!allowed) {
      throw new FlamingoError(
        "SESSION_FORBIDDEN",
        `Caller '${callerUid ?? "anonymous"}' is not a participant of session '${sessionId}'.`,
      );
    }
    return {
      id: ses.id,
      agentId: ses.agentId,
      participants: ses.participants,
      status: ses.status,
    };
  }

  private managedSession(auth: AuthContext, sessionId: string): AgentSessionRecord {
    const ses = this.getSessionSync(sessionId);
    if (ses && this.threads.registered(ses.id)) {
      const caller = this.threadAccess(auth);
      if (ses.agentId !== caller.uid && !isDatabaseOwner(caller)) {
        throw new FlamingoError("SESSION_FORBIDDEN", "Only the agent or a database owner can manage this session.");
      }
    }
    if (!ses) throw new FlamingoError("NOT_FOUND", `AgentSession '${sessionId}' not found.`);
    return ses;
  }

  async addSessionParticipant(
    auth: AuthContext,
    sessionId: string,
    participantId: string,
  ): Promise<AgentSessionRecord> {
    this.deps.assertOrg(auth);
    const now = new Date().toISOString();
    return this.deps.transactionSync(() => {
      const ses = this.managedSession(auth, sessionId);
      const next = [...new Set([...ses.participants, participantId])];
      this.deps.sql.exec(
        "UPDATE _sessions SET participants_json = ?, updated_at = ? WHERE id = ?",
        JSON.stringify(next),
        now,
        sessionId,
      );
      return { ...ses, participants: next, updatedAt: now };
    });
  }

  async removeSessionParticipant(
    auth: AuthContext,
    sessionId: string,
    participantId: string,
  ): Promise<AgentSessionRecord> {
    this.deps.assertOrg(auth);
    const now = new Date().toISOString();
    return this.deps.transactionSync(() => {
      const ses = this.managedSession(auth, sessionId);
      const next = ses.participants.filter((p) => p !== participantId);
      this.deps.sql.exec(
        "UPDATE _sessions SET participants_json = ?, updated_at = ? WHERE id = ?",
        JSON.stringify(next),
        now,
        sessionId,
      );
      return { ...ses, participants: next, updatedAt: now };
    });
  }

  private closeSessionSync(session: AgentSessionRecord): AgentSessionRecord {
    const now = new Date().toISOString();
    this.deps.sql.exec(
      "UPDATE _sessions SET status = 'closed', updated_at = ? WHERE id = ?",
      now,
      session.id,
    );
    this.threads.close(session.id);
    this.deps.views.end(session.id);
    return { ...session, status: "closed", updatedAt: now };
  }

  async closeSession(auth: AuthContext, sessionId: string): Promise<AgentSessionRecord> {
    this.deps.assertOrg(auth);
    return this.deps.transactionSync(() => this.closeSessionSync(this.managedSession(auth, sessionId)));
  }
}
