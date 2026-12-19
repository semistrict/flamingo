import {
  FlamingoError,
  isCommentsPath,
  isReservedPath,
  RESERVED_COMMENTS_COLLECTION,
  type AuthContext,
  type CommentsDatabaseRpcApi,
  type DatabaseAgentInfo,
  type PageLogInput,
  type SiteDatabaseRpcApi,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { rpcGuard } from "../rpc-errors.ts";
import {
  ConnectedDatabaseCapability,
  DB_INTERNAL,
  GuardedDatabaseCapability,
  pageViewer,
  type CurrentAuth,
  type DatabaseGuardPolicy,
} from "./guards.ts";

function isLegacyExtPath(path: string): boolean {
  return path.replace(/^\/+|\/+$/g, "").startsWith("ext:");
}

function assertSiteReadable(path: string): void {
  if (isLegacyExtPath(path)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Pages and code_execute code cannot read '${path}': legacy ext: collections are locked down.`,
    );
  }
}

function assertSiteWritable(path: string): void {
  if (isReservedPath(path)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Pages and code_execute code cannot write to '${path}': the flamingo: collections are isolated from hosted page scripts.`,
    );
  }
  if (isLegacyExtPath(path)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Pages and code_execute code cannot write to '${path}': legacy ext: collections are locked down.`,
    );
  }
}

/**
 * A hosted page's view of its database, acting as the page's viewer, and `code_execute` code's
 * `env.DB`, acting as its caller: the same data plane for both. No admin capability, and no
 * writes to the reserved `flamingo:` collections (a page must not rewrite itself or install
 * outside APIs, even when its viewer is the database owner). Security Rules apply as they do to
 * any direct access.
 */
export class SiteDatabaseCapability extends ConnectedDatabaseCapability implements SiteDatabaseRpcApi {
  /**
   * As `auth`, rechecked with `current` on every call: by default, a page viewer's sign-in
   * ({@link pageViewer}).
   */
  constructor(
    env: Env,
    auth: AuthContext,
    databaseId: string,
    origin?: string,
    current: CurrentAuth = pageViewer(env, auth, databaseId),
  ) {
    super(env, auth, databaseId, origin, current, {
      assertReadable: assertSiteReadable,
      assertWritable: assertSiteWritable,
    });
  }

  reportLogs(entries: PageLogInput[]): Promise<{ accepted: number; dropped: number }> {
    const ctx = this[DB_INTERNAL];
    return ctx.run("data:read", (auth) => ctx.stub(auth.orgId).recordPageLogs(auth, entries));
  }

  /** Not available to pages; answers with a clear error instead of an unknown-method failure. */
  admin(): Promise<never> {
    return rpcGuard(async () => {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        "Pages and code_execute code cannot administer their database (rules, roles, checkpoints); use MCP or the Inspector.",
      );
    });
  }
}

const COMMENTS_GUARD_POLICY: DatabaseGuardPolicy = {
  assertReadable(path) {
    if (!isCommentsPath(path)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Comments capability can only access '${RESERVED_COMMENTS_COLLECTION}/*'.`,
      );
    }
  },
  assertQuery(req) {
    if (req.collectionGroup) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        "Comments capability cannot run unrestricted collectionGroup queries.",
      );
    }
  },
  assertWritable(path) {
    if (!isCommentsPath(path)) {
      throw new FlamingoError(
        "FORBIDDEN_SCOPE",
        `Comments capability can only write inside '${RESERVED_COMMENTS_COLLECTION}/*'.`,
      );
    }
  },
};

/**
 * Attenuated database capability minted for the built-in Shell Comments UI.
 * Scoped strictly to `flamingo:comments` (and its `replies`/`reactions` subcollections) plus
 * `actors()`, and stamps `auth.surface = "comments"` for built-in Security Rules evaluation.
 */
export class CommentsDatabaseCapability extends GuardedDatabaseCapability implements CommentsDatabaseRpcApi {
  constructor(
    env: Env,
    auth: AuthContext,
    databaseId: string,
    origin?: string,
  ) {
    const commentsAuth: AuthContext = { ...auth, surface: "comments" };
    super(env, commentsAuth, databaseId, origin, pageViewer(env, commentsAuth, databaseId), COMMENTS_GUARD_POLICY);
  }

  actors(): Promise<DatabaseAgentInfo[]> {
    const ctx = this[DB_INTERNAL];
    return ctx.run("data:read", (auth) => ctx.stub(auth.orgId).listActors(auth));
  }
}
