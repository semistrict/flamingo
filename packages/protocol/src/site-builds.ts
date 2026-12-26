import { z } from "zod";
import { FlamingoError } from "./errors.ts";
import { ProjectSiteRedirectsSchema, SiteThemeModeSchema } from "./project.ts";
import type { SiteAppDescriptor } from "./site-app.ts";

/**
 * A site build: the files a site serves when they are not simply its source, such as what
 * `site.build` wrote. Builds are kept outside the site's Git repository, which holds source and
 * configuration only. A build is uploaded in three steps, and shows only after the last:
 *
 *  1. `POST /v1/orgs/:orgId/sites/:siteId/builds` ({@link SiteBuildCreateSchema}) names every file
 *     by its hash, and answers which contents the site does not have yet.
 *  2. `POST …/builds/:buildId/files` ({@link encodeSiteBuildFiles}) sends those, in as many
 *     requests as they need.
 *  3. Pushing the commit it was made of (`forPush`) puts the complete build live together with the
 *     commit. `POST …/builds/:buildId/publish` does so without a push, for a commit the site has.
 *
 * `GET …/builds?commit=…` ({@link SiteBuildOfCommit}) says whether a commit has its build already.
 */

export const MAX_SITE_BUILD_FILES = 20_000;
/** Larger files belong in assets. */
export const MAX_SITE_BUILD_FILE_BYTES = 2 * 1024 * 1024;
/** Most one request of file contents may hold. */
export const MAX_SITE_BUILD_UPLOAD_BYTES = 8 * 1024 * 1024;
/** Builds kept besides the live one, to go back to. */
export const KEPT_SITE_BUILDS = 5;

/**
 * Sent as `1` with a `git push` whose commit a build will follow, by CLIs up to 0.11, which upload it
 * afterwards: the site goes on serving what it does until that build is published.
 */
export const BUILD_FOLLOWS_HEADER = "X-Flamingo-Build-Follows";

/** A file's path within the site, without a leading slash (`assets/app.js`). */
const SitePathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((path) => path.split("/").every((part) => part !== "" && part !== "." && part !== ".."), {
    message: "Must be a relative path without empty, '.' or '..' parts.",
  });

const SHA256_RE = /^[0-9a-f]{64}$/;
/** A Git commit's ID. */
export const SiteBuildCommitSchema = z.string().regex(/^[0-9a-f]{40}$/);

/** `flamingo/charts`, `flamingo/icons/rocket`, `three`, `@react-three/fiber`. One that this Flamingo does not have is left out of the page. */
const SitePackageSchema = z.string().max(200).regex(/^@?[a-z0-9][a-z0-9./-]*$/);

/** An app compiled into the build; every path is one of the build's files. */
const SiteAppDescriptorSchema: z.ZodType<SiteAppDescriptor> = z
  .object({
    entry: SitePathSchema,
    modules: z.array(SitePathSchema).min(1),
    styles: z.array(SitePathSchema),
    packages: z.object({ page: z.array(SitePackageSchema), later: z.array(SitePackageSchema) }).strict().optional(),
  })
  .strict();

/** How a build's pages are served: what applies then of `site` in `flamingo.jsonc`, and of the app compiled into it. */
export const SiteBuildSettingsSchema = z
  .object({
    spa: z.boolean().optional(),
    hideChrome: z.boolean().optional(),
    comments: z.boolean().optional(),
    presence: z.boolean().optional(),
    theme: SiteThemeModeSchema.optional(),
    cacheControl: z.string().trim().min(1).optional(),
    redirects: ProjectSiteRedirectsSchema.optional(),
    app: SiteAppDescriptorSchema.optional(),
  })
  .strict();
export type SiteBuildSettings = z.infer<typeof SiteBuildSettingsSchema>;

export const SiteBuildFileSchema = z
  .object({
    path: SitePathSchema,
    /** SHA-256 of the contents, in lowercase hex. */
    hash: z.string().regex(SHA256_RE),
    size: z.number().int().min(0).max(MAX_SITE_BUILD_FILE_BYTES),
  })
  .strict();
export type SiteBuildFile = z.infer<typeof SiteBuildFileSchema>;

export const SiteBuildCreateSchema = z
  .object({
    /** The commit the build was made from. */
    sourceCommit: SiteBuildCommitSchema,
    /** Go live even though the live commit is not an ancestor of `sourceCommit`. */
    force: z.boolean().default(false),
    /** The commit is about to be pushed, and that push is what puts the build live. */
    forPush: z.boolean().default(false),
    /** Nothing uncommitted is in it, so whoever pushes the commit needs to make no other. */
    clean: z.boolean().default(false),
    settings: SiteBuildSettingsSchema.default({}),
    files: z.array(SiteBuildFileSchema).min(1).max(MAX_SITE_BUILD_FILES),
  })
  .strict()
  .superRefine(({ settings: { app }, files }, ctx) => {
    if (!app) return;
    const paths = new Set(files.map((file) => file.path));
    const absent = [app.entry, ...app.modules, ...app.styles].filter((path) => !paths.has(path));
    if (absent.length > 0) {
      ctx.addIssue({ code: "custom", path: ["settings", "app"], message: `Names files the build does not have: ${absent.join(", ")}.` });
    }
  });
export type SiteBuildCreate = z.input<typeof SiteBuildCreateSchema>;

export interface SiteBuildCreated {
  buildId: string;
  /** Hashes of the contents still to send, each once. */
  missing: string[];
}

/** What `GET …/builds?commit=…` answers. */
export interface SiteBuildOfCommit {
  /** The build that a push of the commit puts live. Null: there is none, or it has uncommitted changes in it. */
  buildId: string | null;
}

export interface SiteBuildInfo {
  id: string;
  /** Null: not known, as an old CLI did not say. */
  sourceCommit: string | null;
  createdAt: string;
  createdBy: string | null;
  /** When it last went live. */
  publishedAt: string;
  live: boolean;
  fileCount: number;
  sizeBytes: number;
}

/** What `site_inspect({ section: "builds" })` answers: newest first, complete builds only. */
export interface SiteBuildList {
  /** Null: the site serves its files from its Git repository. */
  liveBuildId: string | null;
  builds: SiteBuildInfo[];
}

const HASH_BYTES = 32;
const FRAME_HEADER_BYTES = HASH_BYTES + 4;

/** Bytes a file's contents take in a request of {@link encodeSiteBuildFiles}. */
export function siteBuildFrameBytes(size: number): number {
  return FRAME_HEADER_BYTES + size;
}

/** The body of a `…/files` request: each file as its hash (32 bytes), its length (uint32, big endian) and its contents. */
export function encodeSiteBuildFiles(
  files: readonly { hash: string; content: Uint8Array }[],
): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(files.reduce((total, file) => total + siteBuildFrameBytes(file.content.byteLength), 0));
  const view = new DataView(body.buffer);
  let offset = 0;
  for (const { hash, content } of files) {
    for (let i = 0; i < HASH_BYTES; i++) body[offset + i] = Number.parseInt(hash.slice(i * 2, i * 2 + 2), 16);
    view.setUint32(offset + HASH_BYTES, content.byteLength);
    body.set(content, offset + FRAME_HEADER_BYTES);
    offset += siteBuildFrameBytes(content.byteLength);
  }
  return body;
}

/** Read what {@link encodeSiteBuildFiles} wrote. The receiver still has to check each hash. */
export function decodeSiteBuildFiles(body: Uint8Array): Array<{ hash: string; content: Uint8Array }> {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const files: Array<{ hash: string; content: Uint8Array }> = [];
  let offset = 0;
  while (offset < body.byteLength) {
    const start = offset + FRAME_HEADER_BYTES;
    const end = start <= body.byteLength ? start + view.getUint32(offset + HASH_BYTES) : Number.POSITIVE_INFINITY;
    if (end > body.byteLength) {
      throw new FlamingoError("INVALID_QUERY", "The build's file contents are cut short.", {
        hint: "Send each file as its SHA-256 (32 bytes), its length (uint32, big endian) and its contents.",
      });
    }
    const hash = Array.from(body.subarray(offset, offset + HASH_BYTES), (b) => b.toString(16).padStart(2, "0")).join("");
    files.push({ hash, content: body.subarray(start, end) });
    offset = end;
  }
  return files;
}
