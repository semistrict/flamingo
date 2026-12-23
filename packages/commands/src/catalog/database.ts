import { z } from "zod";
import {
  DatabaseFolderNameSchema,
  DatabaseNameSchema,
  MAX_SLUG_LENGTH,
  RESTORE_WINDOW_DAYS,
  SlugSchema,
} from "@flamingo/protocol";
import { defineCommand } from "../command.ts";
import { pageAuthoring, databaseId, READ_ONLY, AuditFilterShape, forwardIssues } from "./shared.ts";

export const DATABASE_COMMANDS = [
  defineCommand({
    name: "database_inspect",
    title: "Inspect Database",
    description: [
      "Read a database's metadata, Git repo status, or control-plane audit log (choose `section`, default `'summary'`):",
      "`summary` — name, folder, collections with document counts and timestamps, hosted page routes, installed API IDs, asset count/bytes, rules version, and template status;",
      "`git` — hosted Git remote URL, HEAD, refs, object count, and last deployed commit SHA;",
      "`audit_log` — sharded control-plane audit log (newest first: create/rename/move, templates, rules, roles, checkpoints/rollbacks, hosted page publishes, API changes; excludes ordinary record CRUD).",
    ].join(" "),
    requiredScopes: ["org:read"],
    input: z.object({
      databaseId,
      section: z
        .enum(["summary", "git", "audit_log"])
        .default("summary")
        .describe("Which database view to inspect (default 'summary')."),
      ...AuditFilterShape,
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input): Promise<unknown> => {
      if (input.section === "git") {
        if (!backend.databaseGitStatus) {
          throw new Error("Git repository inspection is not supported by this backend.");
        }
        return backend.databaseGitStatus(auth, { databaseId: input.databaseId });
      }
      if (input.section === "audit_log") {
        return backend.databaseAuditLog(auth, {
          databaseId: input.databaseId,
          ...(input.action !== undefined ? { action: input.action } : {}),
          ...(input.resourceType !== undefined ? { resourceType: input.resourceType } : {}),
          ...(input.resourceId !== undefined ? { resourceId: input.resourceId } : {}),
          ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
          ...(input.since !== undefined ? { since: input.since } : {}),
          ...(input.until !== undefined ? { until: input.until } : {}),
          limit: input.limit ?? 50,
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        });
      }
      return backend.databaseSummary(auth, { databaseId: input.databaseId });
    },
  }),

  defineCommand({
    name: "database_manage",
    title: "Manage Databases & Folders",
    description: [
      "Create, clone, update, delete, checkpoint/rollback databases, or manage shared organization folders (`db:manage`):",
      "`create` — provision a new isolated database (optional `name`, client `id` for idempotent retries, `template` slug or `<orgId>/<databaseId>`, `folderId`);",
      "`clone` — copy a database into a new one you own (`databaseId`, optional `name`, `id`, `folderId`; of a database you don't own, only the documents and files Security Rules let you read, with `partial: true` when some were left out; omits secrets, `$identity`, roles, sessions, checkpoints, audit log);",
      "`update` — rename (`name`), update URL slug (`slug`), move to/out of a folder (`folderId` or `null`, supports single `databaseId` or bulk `databaseIds` up to 100), and/or share/unshare as an org template (`template: { title, description? } | null`);",
      "`delete` — permanently delete a database and schedule deletion of its files (requires `databaseId` and matching `confirmDatabaseId`);",
      "`checkpoint` — save a checkpoint before risky writes or rule updates (`databaseId`, optional `label`);",
      `\`rollback\` — restore a database to a checkpoint taken within ${RESTORE_WINDOW_DAYS} days (\`databaseId\`, \`checkpointId\`; files are retained across the ${RESTORE_WINDOW_DAYS}-day window);`,
      "`record_deploy` — stamp the deployed Git commit SHA on the database after pushing source and publishing compiled output (rejects stale non-descendant commits unless `allowNonDescendant: true`);",
      "`folder_create` / `folder_rename` / `folder_delete` — create (`name`), rename (`folderId`, `name`), or delete (`folderId`; moves databases back to Unfiled) a shared organization folder.",
    ].join(" "),
    requiredScopes: ["db:manage"],
    input: z
      .object({
        action: z
          .enum([
            "create",
            "clone",
            "update",
            "delete",
            "checkpoint",
            "rollback",
            "record_deploy",
            "folder_create",
            "folder_rename",
            "folder_delete",
          ])
          .describe("Database or folder lifecycle action to perform."),
        databaseId: z.string().min(1).optional().describe("Target database ID (required for clone, update, delete, checkpoint, rollback)."),
        databaseIds: z
          .array(z.string().min(1))
          .min(1)
          .max(100)
          .optional()
          .describe("For action='update': move up to 100 databases to folderId at once."),
        name: z.string().min(1).max(64).optional().describe("Database name (1–64 chars) or folder name."),
        slug: z
          .string()
          .min(1)
          .max(MAX_SLUG_LENGTH)
          .optional()
          .describe("For update: DNS-safe URL slug (lowercase letters, digits, hyphens) for the database's short site URL."),
        id: z.string().min(1).max(64).optional().describe("For create/clone: caller-chosen database ID for safe retries."),
        template: z
          .union([
            z.string().min(1),
            z.object({ title: z.string().min(1).max(120), description: z.string().max(2000).optional() }),
            z.null(),
          ])
          .optional()
          .describe("For create: template slug or '<orgId>/<databaseId>'. For update: { title, description? } to share as a template, or null to unshare."),
        folderId: z
          .string()
          .nullable()
          .optional()
          .describe("Shared folder ID (null or empty string unfiles on update/clone; required for folder_rename/folder_delete)."),
        confirmDatabaseId: z.string().min(1).optional().describe("For delete: must match databaseId."),
        label: z.string().max(128).optional().describe("For checkpoint: optional human-readable label."),
        checkpointId: z.string().min(1).optional().describe("For rollback: checkpoint ID (chk_...)."),
        commit: z.string().regex(/^[0-9a-fA-F]{40}$/).optional().describe("For record_deploy: 40-char Git commit SHA-1."),
        ref: z.string().min(1).max(256).optional().describe("For record_deploy: Git ref deployed (default HEAD)."),
        allowNonDescendant: z.boolean().optional().describe("For record_deploy: allow deploying a non-descendant commit (e.g. rollback)."),
      })
      .superRefine((input, ctx) => {
        switch (input.action) {
          case "create": {
            if (input.template !== undefined && typeof input.template !== "string") {
              ctx.addIssue({ code: "custom", path: ["template"], message: "For action='create', template must be a template slug or '<orgId>/<databaseId>' string." });
            }
            if (input.folderId === null) {
              ctx.addIssue({ code: "custom", path: ["folderId"], message: "Omit folderId instead of passing null when creating a database." });
            }
            break;
          }
          case "clone": {
            if (!input.databaseId) {
              ctx.addIssue({ code: "custom", path: ["databaseId"], message: "databaseId is required for action='clone'." });
            }
            if (input.name !== undefined) {
              const r = DatabaseNameSchema.safeParse(input.name);
              if (!r.success) forwardIssues(r, ctx, ["name"]);
            }
            break;
          }
          case "update": {
            const hasName = input.name !== undefined;
            const hasFolder = input.folderId !== undefined;
            const hasSlug = input.slug !== undefined;
            const hasTemplate = input.template !== undefined;
            if (!hasName && !hasFolder && !hasSlug && !hasTemplate) {
              ctx.addIssue({
                code: "custom",
                path: [],
                message: "For action='update', provide at least one of 'name', 'folderId', 'slug', or 'template'.",
              });
            }
            if (input.databaseIds && input.databaseIds.length > 0) {
              if (hasName || hasSlug || hasTemplate) {
                ctx.addIssue({
                  code: "custom",
                  path: ["databaseIds"],
                  message: "Bulk 'databaseIds' updates only support moving databases with 'folderId'.",
                });
              }
            } else if (!input.databaseId) {
              ctx.addIssue({
                code: "custom",
                path: ["databaseId"],
                message: "Provide 'databaseId' (or 'databaseIds' for a bulk folder move) for action='update'.",
              });
            }
            if (hasName) {
              const r = DatabaseNameSchema.safeParse(input.name);
              if (!r.success) forwardIssues(r, ctx, ["name"]);
            }
            if (hasSlug) {
              const r = SlugSchema.safeParse(input.slug!.trim().toLowerCase());
              if (!r.success) forwardIssues(r, ctx, ["slug"]);
            }
            if (hasTemplate && typeof input.template === "string") {
              ctx.addIssue({
                code: "custom",
                path: ["template"],
                message: "For action='update', template must be { title, description? } or null.",
              });
            }
            break;
          }
          case "delete": {
            if (!input.databaseId) ctx.addIssue({ code: "custom", path: ["databaseId"], message: "databaseId is required for action='delete'." });
            if (!input.confirmDatabaseId) ctx.addIssue({ code: "custom", path: ["confirmDatabaseId"], message: "confirmDatabaseId is required for action='delete'." });
            break;
          }
          case "checkpoint": {
            if (!input.databaseId) ctx.addIssue({ code: "custom", path: ["databaseId"], message: "databaseId is required for action='checkpoint'." });
            break;
          }
          case "rollback": {
            if (!input.databaseId) ctx.addIssue({ code: "custom", path: ["databaseId"], message: "databaseId is required for action='rollback'." });
            if (!input.checkpointId) ctx.addIssue({ code: "custom", path: ["checkpointId"], message: "checkpointId is required for action='rollback'." });
            break;
          }
          case "record_deploy": {
            if (!input.databaseId) ctx.addIssue({ code: "custom", path: ["databaseId"], message: "databaseId is required for action='record_deploy'." });
            if (!input.commit) ctx.addIssue({ code: "custom", path: ["commit"], message: "commit (40-char SHA-1) is required for action='record_deploy'." });
            break;
          }
          case "folder_create": {
            const r = DatabaseFolderNameSchema.safeParse(input.name);
            if (!r.success) forwardIssues(r, ctx, ["name"]);
            break;
          }
          case "folder_rename": {
            if (!input.folderId?.trim()) ctx.addIssue({ code: "custom", path: ["folderId"], message: "folderId is required for action='folder_rename'." });
            const r = DatabaseFolderNameSchema.safeParse(input.name);
            if (!r.success) forwardIssues(r, ctx, ["name"]);
            break;
          }
          case "folder_delete": {
            if (!input.folderId?.trim()) ctx.addIssue({ code: "custom", path: ["folderId"], message: "folderId is required for action='folder_delete'." });
            break;
          }
        }
      }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    run: async (backend, auth, input): Promise<unknown> => {
      switch (input.action) {
        case "create": {
          const database = await backend.databaseCreate(auth, {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.id !== undefined ? { id: input.id } : {}),
            ...(typeof input.template === "string" ? { template: input.template } : {}),
            ...(typeof input.folderId === "string" && input.folderId.trim() ? { folderId: input.folderId } : {}),
          });
          return { ...database, pageAuthoring: await pageAuthoring(backend, auth) };
        }
        case "clone":
          return backend.databaseClone(auth, {
            databaseId: input.databaseId!,
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.id !== undefined ? { id: input.id } : {}),
            ...(input.folderId !== undefined ? { folderId: input.folderId } : {}),
          });
        case "update": {
          const normalizedFolder =
            input.folderId === undefined
              ? undefined
              : typeof input.folderId === "string"
                ? input.folderId.trim() || null
                : null;
          if (input.databaseIds && input.databaseIds.length > 0) {
            return backend.databaseMoveMany(auth, {
              databaseIds: input.databaseIds,
              folderId: normalizedFolder ?? null,
            });
          }
          const dbId = input.databaseId!;
          let meta: unknown;
          let templateResult: unknown;
          let updatedMeta = false;
          let updatedTemplate = false;
          const normalizedSlug = input.slug !== undefined ? input.slug.trim().toLowerCase() : undefined;
          if (input.name !== undefined || normalizedSlug !== undefined) {
            if ("databaseUpdate" in backend && typeof backend.databaseUpdate === "function") {
              meta = await backend.databaseUpdate(auth, {
                databaseId: dbId,
                ...(input.name !== undefined ? { name: input.name } : {}),
                ...(normalizedSlug !== undefined ? { slug: normalizedSlug } : {}),
              });
            } else {
              if (input.name !== undefined) {
                meta = await backend.databaseRename(auth, { databaseId: dbId, name: input.name });
              }
              if (normalizedSlug !== undefined) {
                meta = await backend.databaseSetSlug(auth, { databaseId: dbId, slug: normalizedSlug });
              }
            }
            updatedMeta = true;
          }
          if (normalizedFolder !== undefined) {
            meta = await backend.databaseMove(auth, { databaseId: dbId, folderId: normalizedFolder });
            updatedMeta = true;
          }
          if (input.template !== undefined && typeof input.template !== "string") {
            templateResult = await backend.databaseTemplateSet(auth, {
              databaseId: dbId,
              template: input.template,
            });
            updatedTemplate = true;
          }
          if (updatedMeta && updatedTemplate) return { database: meta, template: templateResult };
          return updatedTemplate ? templateResult : meta;
        }
        case "delete":
          return backend.databaseDelete(auth, {
            databaseId: input.databaseId!,
            confirmDatabaseId: input.confirmDatabaseId!,
          });
        case "checkpoint":
          return backend.databaseCheckpoint(auth, {
            databaseId: input.databaseId!,
            ...(input.label !== undefined ? { label: input.label } : {}),
          });
        case "rollback":
          return backend.databaseRollback(auth, {
            databaseId: input.databaseId!,
            checkpointId: input.checkpointId!,
          });
        case "record_deploy": {
          if (!backend.databaseRecordGitDeploy) {
            throw new Error("Recording Git deployments is not supported by this backend.");
          }
          return backend.databaseRecordGitDeploy(auth, {
            databaseId: input.databaseId!,
            commit: input.commit!,
            ...(input.ref !== undefined ? { ref: input.ref } : {}),
            ...(input.allowNonDescendant !== undefined ? { force: input.allowNonDescendant } : {}),
          });
        }
        case "folder_create":
          return backend.folderCreate(auth, { name: input.name! });
        case "folder_rename":
          return backend.folderRename(auth, { folderId: input.folderId!, name: input.name! });
        case "folder_delete":
          return backend.folderDelete(auth, { folderId: input.folderId! });
      }
    },
  }),
] as const;
