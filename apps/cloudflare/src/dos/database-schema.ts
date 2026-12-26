import { UPLOAD_TABLES_SQL } from "./asset-uploads.ts";
import { DATABASE_AUDIT_SQL } from "./audit-log.ts";
import { CHANGE_LOG_TABLES_SQL } from "./change-log.ts";
import { ASSET_TABLES_SQL } from "./database-assets.ts";
import { BINDINGS_TABLES_SQL } from "./database-bindings.ts";
import { CHECKPOINT_COLUMN_MIGRATIONS, CHECKPOINTS_TABLES_SQL } from "./database-checkpoints.ts";
import { GIT_TABLES_SQL } from "./database-git.ts";
import { IDEMPOTENCY_TABLE_SQL } from "./database-idempotency.ts";
import { FULL_TEXT_TABLE_SQL, INDEX_TABLES_SQL, VECTOR_TABLES_SQL } from "./database-indexes.ts";
import { ORDERED_INDEX_TABLES_SQL } from "./ordered-index.ts";
import { KEY_MATERIAL_COLUMN_MIGRATIONS } from "./database-key-material.ts";
import { KEY_TABLES_SQL } from "./database-keyring.ts";
import { META_TABLE_SQL, USAGE_OUTBOX_TABLE_SQL } from "./database-lifecycle.ts";
import { LIVE_QUERY_COLUMN_MIGRATIONS, LIVE_QUERY_TABLES_SQL } from "./database-live-query.ts";
import { LOG_TABLES_SQL } from "./database-logs.ts";
import { OBJECT_COLUMN_MIGRATIONS, OBJECT_TABLES_SQL } from "./database-objects.ts";
import { ROLES_TABLE_SQL } from "./database-roles.ts";
import { RULES_TABLES_SQL } from "./database-rules.ts";
import { SCHEDULE_TABLES_SQL } from "./database-schedules.ts";
import { SESSIONS_TABLES_SQL } from "./database-sessions.ts";
import { TRIGGER_TABLES_SQL } from "./database-triggers.ts";
import { PAGE_API_COLUMN_MIGRATIONS, PAGE_API_TABLES_SQL } from "./page-apis.ts";
import { VIEW_SQL } from "./page-views.ts";
import { RECORD_TABLES_SQL } from "./record-store.ts";
import { SCHEDULED_TASK_COLUMN_MIGRATIONS, SCHEDULED_TASKS_SQL } from "./scheduled-tasks.ts";
import { SECRET_COLUMN_MIGRATIONS, SECRET_TABLES_SQL } from "./secret-store.ts";
import { SITE_BUILD_COLUMN_MIGRATIONS, SITE_BUILD_TABLES_SQL } from "./site-builds.ts";
import { addMissingColumns } from "./sql-schema.ts";

export interface DatabaseSchemaDependencies {
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  getMetaValue(key: string): string | null;
  setMetaValue(key: string, value: string): void;
  forgetDeclaredHashesSync(): void;
  scheduleRoleSync(runAt: number): void;
}

/**
 * One-time SQLite schema setup and additive column migrations for `DatabaseDO`.
 * Must ONLY be invoked from `DatabaseDO`'s constructor inside `setUpDurableObject`.
 */
export function initializeDatabaseSchemaSync(deps: DatabaseSchemaDependencies): { ftsAvailable: boolean } {
  const { sql } = deps;
  sql.exec(KEY_TABLES_SQL);
  sql.exec(SECRET_TABLES_SQL);
  addMissingColumns(sql, SECRET_COLUMN_MIGRATIONS);
  sql.exec(PAGE_API_TABLES_SQL);
  sql.exec(BINDINGS_TABLES_SQL);
  sql.exec(VIEW_SQL);
  addMissingColumns(sql, [["_view_invitations", "control", "INTEGER NOT NULL DEFAULT 0"]]);
  sql.exec(LOG_TABLES_SQL);
  sql.exec(RECORD_TABLES_SQL);
  sql.exec(CHANGE_LOG_TABLES_SQL);
  addMissingColumns(sql, PAGE_API_COLUMN_MIGRATIONS);
  sql.exec(`
    ${META_TABLE_SQL}

    ${ROLES_TABLE_SQL}

    ${RULES_TABLES_SQL}

    ${INDEX_TABLES_SQL}
    ${ORDERED_INDEX_TABLES_SQL}

    ${ASSET_TABLES_SQL}

    ${IDEMPOTENCY_TABLE_SQL}

    ${SESSIONS_TABLES_SQL}

    ${LIVE_QUERY_TABLES_SQL}

    ${VECTOR_TABLES_SQL}

    ${USAGE_OUTBOX_TABLE_SQL}

    ${CHECKPOINTS_TABLES_SQL}

    ${DATABASE_AUDIT_SQL}

    ${SCHEDULE_TABLES_SQL}

    ${TRIGGER_TABLES_SQL}

  `);
  sql.exec(SCHEDULED_TASKS_SQL);
  addMissingColumns(sql, SCHEDULED_TASK_COLUMN_MIGRATIONS);
  addMissingColumns(sql, LIVE_QUERY_COLUMN_MIGRATIONS);
  addMissingColumns(sql, CHECKPOINT_COLUMN_MIGRATIONS);
  addMissingColumns(sql, KEY_MATERIAL_COLUMN_MIGRATIONS);
  addMissingColumns(sql, OBJECT_COLUMN_MIGRATIONS);
  deps.forgetDeclaredHashesSync();
  sql.exec(OBJECT_TABLES_SQL);
  sql.exec(UPLOAD_TABLES_SQL);
  sql.exec(GIT_TABLES_SQL);
  sql.exec(SITE_BUILD_TABLES_SQL);
  addMissingColumns(sql, SITE_BUILD_COLUMN_MIGRATIONS);
  // Existing databases backfill direct grants on first activation, off the request path.
  if (deps.getMetaValue("org_id") && !deps.getMetaValue("role_catalog")) {
    deps.transactionSync(() => {
      deps.scheduleRoleSync(Date.now());
      deps.setMetaValue("role_catalog", "1");
    });
  }

  // Opt-in FTS5 full-text index table
  let ftsAvailable: boolean;
  try {
    sql.exec(FULL_TEXT_TABLE_SQL);
    ftsAvailable = true;
  } catch {
    ftsAvailable = false;
  }
  return { ftsAvailable };
}
