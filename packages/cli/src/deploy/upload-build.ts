import { createHash } from "node:crypto";
import {
  encodeSiteBuildFiles,
  errorFromResponse,
  FlamingoError,
  MAX_SITE_BUILD_UPLOAD_BYTES,
  siteBuildFrameBytes,
  type SiteBuildCreate,
  type SiteBuildCreated,
  type SiteBuildInfo,
} from "@flamingo/protocol";
import type { SiteFile } from "../project/site-files.ts";
import { inParallel } from "./in-parallel.ts";

const CONCURRENT_UPLOADS = 4;
const UPLOAD_ATTEMPTS = 3;

export interface SiteBuildUpload extends Pick<SiteBuildCreate, "sourceCommit" | "force" | "settings"> {
  /** The site's API, e.g. `https://flamingo.example.com/v1/orgs/org_1/sites/site_1`. */
  siteApiUrl: string;
  token: string;
  files: readonly SiteFile[];
  fetch?: typeof globalThis.fetch;
  /** Wait before the nth retry of an upload (default 250 ms, doubling). */
  retryDelayMs?: (retry: number) => number;
}

export interface UploadedSiteBuild extends SiteBuildInfo {
  /** File contents the site did not have yet, and their bytes. */
  uploadedFiles: number;
  uploadedBytes: number;
}

interface HashedContent {
  hash: string;
  content: Uint8Array;
}

/** Store the files as a build of the site and make it live. The site changes only once all of it is there. */
export async function uploadSiteBuild(upload: SiteBuildUpload): Promise<UploadedSiteBuild> {
  const hashed = upload.files.map(({ path, bytes }) => ({ path, content: bytes, hash: sha256(bytes) }));
  const created = await post<SiteBuildCreated>(upload, "", {
    json: {
      sourceCommit: upload.sourceCommit,
      force: upload.force,
      settings: upload.settings,
      files: hashed.map(({ path, hash, content }) => ({ path, hash, size: content.byteLength })),
    } satisfies SiteBuildCreate,
  });

  const byHash = new Map(hashed.map((file) => [file.hash, file]));
  const missing = created.missing.flatMap((hash) => byHash.get(hash) ?? []);
  const buildPath = `/${encodeURIComponent(created.buildId)}`;
  await inParallel(packUploads(missing), CONCURRENT_UPLOADS, (contents, signal) =>
    sendContents(upload, `${buildPath}/files`, contents, signal),
  );

  const published = await post<SiteBuildInfo>(upload, `${buildPath}/publish`, {});
  return {
    ...published,
    uploadedFiles: missing.length,
    uploadedBytes: missing.reduce((total, { content }) => total + content.byteLength, 0),
  };
}

/** Split contents into requests, each filled up to what one may hold. */
function packUploads(contents: readonly HashedContent[]): HashedContent[][] {
  const uploads: HashedContent[][] = [];
  let room = 0;
  for (const item of contents) {
    const bytes = siteBuildFrameBytes(item.content.byteLength);
    if (bytes > room) {
      uploads.push([]);
      room = MAX_SITE_BUILD_UPLOAD_BYTES;
    }
    uploads.at(-1)!.push(item);
    room -= bytes;
  }
  return uploads;
}

/** Send one request of contents, again when it fails in a way that may pass: the site keeps each only once. */
async function sendContents(
  upload: SiteBuildUpload,
  path: string,
  contents: readonly HashedContent[],
  signal: AbortSignal,
): Promise<void> {
  const delayMs = upload.retryDelayMs ?? ((retry) => 250 * 2 ** (retry - 1));
  for (let attempt = 1; ; attempt++) {
    try {
      await post(upload, path, { bytes: encodeSiteBuildFiles(contents), signal });
      return;
    } catch (err) {
      if (!mayPass(err) || signal.aborted || attempt >= UPLOAD_ATTEMPTS) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs(attempt)));
    signal.throwIfAborted();
  }
}

function mayPass(err: unknown): boolean {
  if (!(err instanceof FlamingoError) || !err.retryable) return false;
  return err.status >= 500 || err.status === 429 || err.status === 408;
}

async function post<T>(
  { siteApiUrl, token, fetch = globalThis.fetch }: SiteBuildUpload,
  path: string,
  request: { json?: unknown; bytes?: Uint8Array<ArrayBuffer>; signal?: AbortSignal },
): Promise<T> {
  const { json, bytes, signal } = request;
  const url = `${siteApiUrl}/builds${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(json !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(bytes ? { "Content-Type": "application/octet-stream" } : {}),
      },
      body: json !== undefined ? JSON.stringify(json) : bytes,
      signal,
    });
  } catch (err) {
    throw new FlamingoError("UPSTREAM_UNAVAILABLE", `Could not send the build to ${url}: ${reasonOf(err)}`, {
      hint: "The site has not changed. Re-run `npx @semistrict/flamingo deploy`: contents the site already received are not sent again.",
      cause: err,
    });
  }
  if (!response.ok) throw withDeployAdvice(await errorFromResponse(response));
  return (await response.json()) as T;
}

function withDeployAdvice(error: FlamingoError): FlamingoError {
  if (error.code !== "VERSION_CONFLICT") return error;
  return new FlamingoError(error.code, error.message, {
    details: error.details,
    retryable: error.retryable,
    status: error.status,
    hint: "Pull and rebase onto the latest commits (`git pull --rebase`), then re-run `npx @semistrict/flamingo deploy`. Pass --force to override intentionally.",
  });
}

/** `fetch` says only "fetch failed", and keeps why in the cause. */
function reasonOf(err: unknown): string {
  const reason = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  return reason instanceof Error ? reason.message : String(reason);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
