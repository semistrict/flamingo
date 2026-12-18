import { z } from "zod";
import { DOC_SLUGS, SITE_AUTHORING_HINT } from "@flamingo/protocol";
import { assertScopes, defineCommand } from "../command.ts";
import { databaseId, READ_ONLY, peekStringField } from "./shared.ts";

export const PROJECT_DOCS_COMMANDS = [
  defineCommand({
    name: "project_sync",
    title: "Get rsync / scp Sync Commands",
    description: [
      "Preferred download → edit → sync workflow for editing a database's pages, Security Rules, bindings, APIs, and manifest when you have shell access (no Flamingo CLI install required): mints a short-lived encrypted SSH2 token and returns ready-to-run `rsync` and `scp -r` commands (`rsyncPull`, `rsyncPush`, `rsyncDryRun`, `rsyncPushPrune`, `scpPull`, `scpPush`).",
      SITE_AUTHORING_HINT,
      "Run `commands.rsyncPull` to download into a local directory, use your native filesystem tools (recursive search/grep, line-by-line reads, search-and-replace edits, local builds/Git), then run `commands.rsyncPush` to validate rules/HTML/bindings, take an automatic checkpoint, and apply everything in one step.",
      "Choose `scope: 'project'` (default: full layout `flamingo.jsonc`, `flamingo.rules`, `pages/`, `apis/`, `bindings/`) or `scope: 'pages'` (hosted site files in `./pages/` only).",
      "Choose `mode: 'readwrite'` (default; requires `db:manage` + database owner) for push + pull commands, or `mode: 'readonly'` (`data:read`) for pull-only commands.",
      "The returned commands pin the server's Ed25519 host key automatically (`BatchMode=yes`, no password prompt, no `~/.ssh/known_hosts` edits).",
    ].join(" "),
    requiredScopes: [["db:manage", "data:read"]],
    authorize: async (_backend, auth, rawInput) => {
      const mode = peekStringField(rawInput, "mode") ?? "readwrite";
      if (mode === "readonly") {
        assertScopes(auth, "project_sync", ["data:read"]);
      } else {
        assertScopes(auth, "project_sync", ["db:manage"]);
      }
    },
    input: z.object({
      databaseId,
      scope: z
        .enum(["project", "pages"])
        .default("project")
        .describe("Which files to sync: 'project' (full flamingo.jsonc layout) or 'pages' (flamingo:pages only)."),
      mode: z
        .enum(["readwrite", "readonly"])
        .default("readwrite")
        .describe("'readwrite' (push & pull, owner + db:manage) or 'readonly' (pull only, data:read)."),
      ttlSeconds: z
        .number()
        .int()
        .min(60)
        .max(3600)
        .default(900)
        .describe("Token lifetime in seconds (60–3600, default 900)."),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false },
    run: (backend, auth, input) =>
      backend.projectSyncCommand(auth, {
        databaseId: input.databaseId,
        scope: input.scope,
        mode: input.mode,
        ttlSeconds: input.ttlSeconds,
      }),
  }),

  defineCommand({
    name: "docs_get",
    title: "Read Flamingo Docs",
    description:
      `Fetch concise Flamingo developer & agent documentation by slug (${DOC_SLUGS.join(", ")}).`,
    requiredScopes: [],
    input: z.object({ slug: z.enum(DOC_SLUGS) }),
    annotations: READ_ONLY,
    run: (backend, _auth, input) => backend.docsGet(input.slug),
  }),
] as const;
