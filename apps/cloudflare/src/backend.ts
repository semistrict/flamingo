import type { FlamingoBackend } from "@flamingo/commands";
import type { AuditSource } from "@flamingo/protocol";
import type { Env } from "./env.ts";
import { buildApisCodeBackend } from "./backend/apis-code.ts";
import { buildCommentsBackend } from "./backend/comments.ts";
import { createBackendContext } from "./backend/helpers.ts";
import { buildOrgWorkspaceBackend } from "./backend/org-workspace.ts";
import { buildRecordsRulesBackend } from "./backend/records-rules.ts";
import { buildViewsBrowserBackend } from "./backend/views-browser.ts";
import { serverFeatures } from "./server-features.ts";

/**
 * Flamingo's commands (`@flamingo/commands`) run against this Worker's Durable Objects.
 * `source` is the entrypoint the audit log records for each change.
 */
export function buildFlamingoBackend(
  env: Env,
  origin: string,
  source: AuditSource = "mcp",
  thread?: string | null,
): FlamingoBackend {
  const ctx = createBackendContext(env, origin, source, thread);
  return {
    features: serverFeatures(env),
    ...buildOrgWorkspaceBackend(ctx),
    ...buildRecordsRulesBackend(ctx),
    ...buildApisCodeBackend(ctx),
    ...buildCommentsBackend(ctx),
    ...buildViewsBrowserBackend(ctx),
  };
}
