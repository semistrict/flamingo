import type { AuthContext } from "@flamingo/protocol";

/**
 * Sign-ins of embedded pages between the viewer's answer on Flamingo's own page and the frame that
 * waits for it: the two may be in different browsers, so they meet here (`src/embed/sign-in.ts`).
 */
export const EMBED_SIGN_IN_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _embed_sign_ins (
    request_id TEXT PRIMARY KEY,
    answer_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
`;

export type EmbedSignInAnswer =
  /** `auth` is who allowed it: the frame's grant is made for them when it collects the answer. */
  | { status: "approved"; auth: AuthContext }
  | { status: "denied" }
  /** Signed in as someone who cannot see the page. They may still switch accounts and approve. */
  | { status: "no-access" };

export class OrgEmbedSignInStore {
  constructor(private readonly storage: Pick<DurableObjectStorage, "sql" | "transactionSync">) {}

  /** Keep the answer until the frame collects it. A final answer (approved or denied) stays. */
  answer(requestId: string, answer: EmbedSignInAnswer, expiresAt: number): void {
    this.storage.transactionSync(() => {
      this.storage.sql.exec("DELETE FROM _embed_sign_ins WHERE expires_at <= ?", Date.now());
      this.storage.sql.exec(
        `INSERT INTO _embed_sign_ins (request_id, answer_json, expires_at) VALUES (?, ?, ?)
         ON CONFLICT (request_id) DO UPDATE SET answer_json = excluded.answer_json
         WHERE json_extract(answer_json, '$.status') = 'no-access'`,
        requestId,
        JSON.stringify(answer),
        expiresAt,
      );
    });
  }

  /** The answer, if there is one. A final answer is handed out once. */
  collect(requestId: string): EmbedSignInAnswer | null {
    return this.storage.transactionSync(() => {
      const row = this.storage.sql
        .exec<{ answer_json: string }>(
          "SELECT answer_json FROM _embed_sign_ins WHERE request_id = ? AND expires_at > ?",
          requestId,
          Date.now(),
        )
        .toArray()[0];
      if (!row) return null;
      const answer = JSON.parse(row.answer_json) as EmbedSignInAnswer;
      if (answer.status !== "no-access") {
        this.storage.sql.exec("DELETE FROM _embed_sign_ins WHERE request_id = ?", requestId);
      }
      return answer;
    });
  }
}
