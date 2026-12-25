import { z } from "zod";
import {
  SiteFolderNameSchema,
  SiteNameSchema,
  MAX_SLUG_LENGTH,
  RESTORE_WINDOW_DAYS,
  SlugSchema,
} from "@flamingo/protocol";
import { defineCommand } from "../command.ts";
import { siteAuthoring, siteId, READ_ONLY, AuditFilterShape, forwardIssues } from "./shared.ts";

export const SITE_COMMANDS = [
  defineCommand({
    name: "site_inspect",
    title: "Inspect Site",
    description: [
      "Read a site's metadata, Git repo status, builds, or control-plane audit log (choose `section`, default `'summary'`):",
      "`summary` — name, folder, database collections with document counts and timestamps, deployed routes, installed API IDs, asset count/bytes, and rules version;",
      "`git` — hosted Git remote URL, HEAD, refs, object count, and last deployed commit SHA;",
      "`builds` — the stored builds `flamingo deploy` made (what `site.build` wrote), newest first, and which one is live (none: the site serves its Git branch);",
      "`audit_log` — sharded control-plane audit log (newest first: create/rename/move, rules, roles, checkpoints/rollbacks, Git deploys, API changes; excludes ordinary record CRUD).",
    ].join(" "),
    requiredScopes: ["org:read"],
    input: z.object({
      siteId,
      section: z
        .enum(["summary", "git", "builds", "audit_log"])
        .default("summary")
        .describe("Which site view to inspect (default 'summary')."),
      ...AuditFilterShape,
    }),
    annotations: READ_ONLY,
    run: (backend, auth, input): Promise<unknown> => {
      if (input.section === "git") {
        if (!backend.siteGitStatus) {
          throw new Error("Git repository inspection is not supported by this backend.");
        }
        return backend.siteGitStatus(auth, { siteId: input.siteId });
      }
      if (input.section === "builds") {
        if (!backend.siteBuilds) {
          throw new Error("Site builds are not supported by this backend.");
        }
        return backend.siteBuilds(auth, { siteId: input.siteId });
      }
      if (input.section === "audit_log") {
        return backend.siteAuditLog(auth, {
          siteId: input.siteId,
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
      return backend.siteSummary(auth, { siteId: input.siteId });
    },
  }),

  defineCommand({
    name: "site_manage",
    title: "Manage Sites & Folders",
    description: [
      "Create, update, delete, checkpoint/rollback sites, or manage shared organization folders (`site:manage`):",
      "`create` — provision a new isolated site (`name`, optional client `id` for idempotent retries, `folderId`), blank or from a `template` Flamingo ships, sample records included (an unknown name returns the names there are);",
      "`update` — rename (`name`), update URL slug (`slug`), and/or move to/out of a folder (`folderId` or `null`, supports single `siteId` or bulk `siteIds` up to 100);",
      "`delete` — permanently delete a site and schedule deletion of its files (requires `siteId` and matching `confirmSiteId`);",
      "`checkpoint` — save a database checkpoint before risky writes or rule updates (`siteId`, optional `label`);",
      `\`rollback\` — restore a site's database to a checkpoint taken within ${RESTORE_WINDOW_DAYS} days (\`siteId\`, \`checkpointId\`; files are retained across the ${RESTORE_WINDOW_DAYS}-day window);`,
      "`publish_build` — make a kept build live again, without building (`siteId`, `buildId` from `site_inspect` section `builds`): to go back to an earlier deploy, or forward;",
      "`set_preview` — make a screenshot you took the site's preview image on the Console's home page (`siteId`, `contentBase64`: a PNG, ideally 1280x800). Do this after each deploy that changes how the site looks. Everyone who can open the site sees the image, so take it with sample data or as a plain member;",
      "`folder_create` / `folder_rename` / `folder_delete` — create (`name`), rename (`folderId`, `name`), or delete (`folderId`; moves sites back to Unfiled) a shared organization folder.",
    ].join(" "),
    requiredScopes: ["site:manage"],
    input: z
      .object({
        action: z
          .enum([
            "create",
            "update",
            "delete",
            "checkpoint",
            "rollback",
            "publish_build",
            "set_preview",
            "folder_create",
            "folder_rename",
            "folder_delete",
          ])
          .describe("Site or folder lifecycle action to perform."),
        siteId: z.string().min(1).optional().describe("The site's ID, name or slug (required for update, delete, checkpoint, rollback, publish_build, set_preview)."),
        siteIds: z
          .array(z.string().min(1))
          .min(1)
          .max(100)
          .optional()
          .describe("For action='update': move up to 100 sites to folderId at once."),
        name: z.string().min(1).max(64).optional().describe("Site name (1–64 chars) or folder name."),
        slug: z
          .string()
          .min(1)
          .max(MAX_SLUG_LENGTH)
          .optional()
          .describe("For update: DNS-safe URL slug (lowercase letters, digits, hyphens) for the site's short URL."),
        id: z.string().min(1).max(64).optional().describe("For create: caller-chosen site ID for safe retries."),
        template: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("For create: the template to start from, such as 'board' or 'issue-tracker' (`name` then defaults to its title)."),
        folderId: z
          .string()
          .nullable()
          .optional()
          .describe("Shared folder ID (null or empty string unfiles on update; required for folder_rename/folder_delete)."),
        confirmSiteId: z.string().min(1).optional().describe("For delete: the site's ID (never its name or slug)."),
        label: z.string().max(128).optional().describe("For checkpoint: optional human-readable label."),
        checkpointId: z.string().min(1).optional().describe("For rollback: checkpoint ID (chk_...)."),
        buildId: z.string().min(1).optional().describe("For publish_build: build ID (bld_...)."),
        contentBase64: z.string().min(1).optional().describe("For set_preview: the PNG screenshot in base64 (up to 2 MiB decoded)."),
      })
      .superRefine((input, ctx) => {
        switch (input.action) {
          case "create": {
            if (input.folderId === null) {
              ctx.addIssue({ code: "custom", path: ["folderId"], message: "Omit folderId instead of passing null when creating a site." });
            }
            break;
          }
          case "update": {
            const hasName = input.name !== undefined;
            const hasFolder = input.folderId !== undefined;
            const hasSlug = input.slug !== undefined;
            if (!hasName && !hasFolder && !hasSlug) {
              ctx.addIssue({
                code: "custom",
                path: [],
                message: "For action='update', provide at least one of 'name', 'folderId', or 'slug'.",
              });
            }
            if (input.siteIds && input.siteIds.length > 0) {
              if (hasName || hasSlug) {
                ctx.addIssue({
                  code: "custom",
                  path: ["siteIds"],
                  message: "Bulk 'siteIds' updates only support moving sites with 'folderId'.",
                });
              }
            } else if (!input.siteId) {
              ctx.addIssue({
                code: "custom",
                path: ["siteId"],
                message: "Provide 'siteId' (or 'siteIds' for a bulk folder move) for action='update'.",
              });
            }
            if (hasName) {
              const r = SiteNameSchema.safeParse(input.name);
              if (!r.success) forwardIssues(r, ctx, ["name"]);
            }
            if (hasSlug) {
              const r = SlugSchema.safeParse(input.slug!.trim().toLowerCase());
              if (!r.success) forwardIssues(r, ctx, ["slug"]);
            }
            break;
          }
          case "delete": {
            if (!input.siteId) ctx.addIssue({ code: "custom", path: ["siteId"], message: "siteId is required for action='delete'." });
            if (!input.confirmSiteId) ctx.addIssue({ code: "custom", path: ["confirmSiteId"], message: "confirmSiteId is required for action='delete'." });
            break;
          }
          case "checkpoint": {
            if (!input.siteId) ctx.addIssue({ code: "custom", path: ["siteId"], message: "siteId is required for action='checkpoint'." });
            break;
          }
          case "rollback": {
            if (!input.siteId) ctx.addIssue({ code: "custom", path: ["siteId"], message: "siteId is required for action='rollback'." });
            if (!input.checkpointId) ctx.addIssue({ code: "custom", path: ["checkpointId"], message: "checkpointId is required for action='rollback'." });
            break;
          }
          case "publish_build": {
            if (!input.siteId) ctx.addIssue({ code: "custom", path: ["siteId"], message: "siteId is required for action='publish_build'." });
            if (!input.buildId) ctx.addIssue({ code: "custom", path: ["buildId"], message: "buildId is required for action='publish_build'." });
            break;
          }
          case "set_preview": {
            if (!input.siteId) ctx.addIssue({ code: "custom", path: ["siteId"], message: "siteId is required for action='set_preview'." });
            if (!input.contentBase64) ctx.addIssue({ code: "custom", path: ["contentBase64"], message: "contentBase64 is required for action='set_preview'." });
            break;
          }
          case "folder_create": {
            const r = SiteFolderNameSchema.safeParse(input.name);
            if (!r.success) forwardIssues(r, ctx, ["name"]);
            break;
          }
          case "folder_rename": {
            if (!input.folderId?.trim()) ctx.addIssue({ code: "custom", path: ["folderId"], message: "folderId is required for action='folder_rename'." });
            const r = SiteFolderNameSchema.safeParse(input.name);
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
          const site = await backend.siteCreate(auth, {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.id !== undefined ? { id: input.id } : {}),
            ...(input.template !== undefined ? { template: input.template } : {}),
            ...(typeof input.folderId === "string" && input.folderId.trim() ? { folderId: input.folderId } : {}),
          });
          return { ...site, siteAuthoring: await siteAuthoring(backend, auth) };
        }
        case "update": {
          const normalizedFolder =
            input.folderId === undefined
              ? undefined
              : typeof input.folderId === "string"
                ? input.folderId.trim() || null
                : null;
          if (input.siteIds && input.siteIds.length > 0) {
            return backend.siteMoveMany(auth, {
              siteIds: input.siteIds,
              folderId: normalizedFolder ?? null,
            });
          }
          const targetSiteId = input.siteId!;
          let meta: unknown;
          const normalizedSlug = input.slug !== undefined ? input.slug.trim().toLowerCase() : undefined;
          if (input.name !== undefined || normalizedSlug !== undefined) {
            meta = await backend.siteUpdate(auth, {
              siteId: targetSiteId,
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(normalizedSlug !== undefined ? { slug: normalizedSlug } : {}),
            });
          }
          if (normalizedFolder !== undefined) {
            meta = await backend.siteMove(auth, { siteId: targetSiteId, folderId: normalizedFolder });
          }
          return meta;
        }
        case "delete":
          return backend.siteDelete(auth, {
            siteId: input.siteId!,
            confirmSiteId: input.confirmSiteId!,
          });
        case "checkpoint":
          return backend.siteCheckpoint(auth, {
            siteId: input.siteId!,
            ...(input.label !== undefined ? { label: input.label } : {}),
          });
        case "rollback":
          return backend.siteRollback(auth, {
            siteId: input.siteId!,
            checkpointId: input.checkpointId!,
          });
        case "publish_build":
          if (!backend.sitePublishBuild) {
            throw new Error("Site builds are not supported by this backend.");
          }
          return backend.sitePublishBuild(auth, { siteId: input.siteId!, buildId: input.buildId! });
        case "set_preview":
          return backend.siteSetPreview(auth, { siteId: input.siteId!, contentBase64: input.contentBase64! });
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
