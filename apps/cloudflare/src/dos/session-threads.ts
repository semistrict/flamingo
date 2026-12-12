import { FlamingoError, type AgentSessionInfo, type AuthContext } from "@flamingo/protocol";
import { isDatabaseOwner } from "@flamingo/core";

export const SESSION_THREADS_SQL = `
  CREATE TABLE IF NOT EXISTS _session_threads (
    session_id TEXT PRIMARY KEY,
    thread_key TEXT UNIQUE,
    name TEXT NOT NULL,
    agent TEXT NOT NULL
  );
`;

type SummaryRow = AgentSessionInfo & { agentId: string; participants: string } & Record<string, SqlStorageValue>;

function registration({ agentId, participants, ...info }: SummaryRow) {
  return {
    info,
    session: { id: info.id, status: info.status, agentId, participants: JSON.parse(participants) as string[] },
  };
}

const fields = "s.id, t.name, t.agent, s.status, s.created_at AS createdAt, s.updated_at AS updatedAt";
const source = "FROM _sessions s JOIN _session_threads t ON s.id = t.session_id";

/** The principal is verified before looking up a thread. The external key alone grants nothing. */
function key(auth: AuthContext, thread: string): string {
  if (!auth.uid || !thread || thread.length > 256) throw new FlamingoError("INVALID_QUERY", "Invalid thread context.");
  return JSON.stringify([auth.principalType, auth.uid, thread]);
}

export class SessionThreads {
  constructor(private readonly sql: SqlStorage) {}

  current(auth: AuthContext, thread: string) {
    const row = this.sql.exec<SummaryRow>(
      `SELECT ${fields}, s.agent_id AS agentId, s.participants_json AS participants
       ${source} WHERE t.thread_key = ? AND s.status = 'active'`,
      key(auth, thread),
    ).toArray()[0];
    return row ? registration(row) : null;
  }

  register(auth: AuthContext, thread: string, info: AgentSessionInfo) {
    this.sql.exec("INSERT INTO _session_threads VALUES (?, ?, ?, ?)", info.id, key(auth, thread), info.name, info.agent);
  }

  list(auth: AuthContext): AgentSessionInfo[] {
    return this.sql.exec<AgentSessionInfo & Record<string, SqlStorageValue>>(
      `SELECT ${fields} ${source}
       WHERE ? OR s.agent_id = ? OR EXISTS (SELECT 1 FROM json_each(s.participants_json) WHERE value = ?)
       ORDER BY s.status = 'active' DESC, s.updated_at DESC, s.id LIMIT 100`,
      Number(isDatabaseOwner(auth)), auth.uid, auth.uid,
    ).toArray();
  }

  registered(id: string): boolean {
    return this.sql.exec("SELECT 1 FROM _session_threads WHERE session_id = ?", id).toArray().length > 0;
  }

  close(id: string) {
    this.sql.exec("UPDATE _session_threads SET thread_key = NULL WHERE session_id = ?", id);
  }
}
