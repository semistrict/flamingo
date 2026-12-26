import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { findSiteAppEntry, isCompiledSiteFile, normalizeSiteRoute, SITE_PAGE_CONTENT_TYPE, siteContentType, siteRouteAnswers } from "@flamingo/core";
import { isIgnoredSiteFile, PROJECT_MANIFEST_FILENAMES, type SiteError } from "@flamingo/protocol";
import type { LocalResolvedSitePage } from "../runtime/load-worker.ts";
import { LocalAppBuilder, type LocalApp } from "./app.ts";
import { renderErrorPage } from "./error-page.ts";
import { listSiteFiles, type SiteDirectory } from "./files.ts";
import { onceQuiet } from "./once-quiet.ts";
import { readLocalSiteOptions, type LocalSiteOptions } from "./options.ts";
import type { WatchedState } from "./watch.ts";

/** How building the site's app went, when that is not how it went the time before. */
export type SiteCompileEvent = { ok: true } | { ok: false; errors: readonly SiteError[] };

export interface LocalSiteConfig {
  siteDir: string;
  projectDir?: string;
  siteName: string;
  /** Whether open pages reload when a file is saved. */
  reloads: boolean;
  onCompile?: (event: SiteCompileEvent) => void;
}

/** A file that answers a request. */
interface FoundFile {
  route: string;
  bytes: Uint8Array;
}

/**
 * The site in a project's directory, answered from the files as they are at each request: nothing
 * is uploaded, and what is built is written nowhere.
 */
export class LocalSite {
  readonly #config: LocalSiteConfig;
  readonly #app = new LocalAppBuilder();
  #reportedErrors = "";

  constructor(config: LocalSiteConfig) {
    this.#config = { ...config, siteDir: resolve(config.siteDir) };
  }

  /** What answers `rawRoute`; null when the site has nothing there. */
  async resolvePage(rawRoute: string, viewerIsOwner: boolean): Promise<LocalResolvedSitePage | null> {
    const route = normalizeSiteRoute(rawRoute);
    if (!route) return null;
    const options = await readLocalSiteOptions(this.#config.projectDir);
    const served = servedAs(this.#config.siteName, viewerIsOwner, options);

    const redirectTo = options.redirects?.[route];
    if (redirectTo) {
      const contentType = siteContentType(redirectTo, { app: false });
      return { ...served, pageId: route, route: redirectTo, redirectTo, contentType, etag: "" };
    }

    const app = await this.#buildApp(options);
    if (app) return this.#answerFromApp(app, route, options, served);
    const file = await this.#findFile(route, options);
    return file && { ...served, ...fileAnswer(file, siteContentType(file.route, { app: false })) };
  }

  /** Build the app, if the site is one, for `onCompile` to hear how it goes before anyone opens a page. */
  async build(): Promise<void> {
    await this.#buildApp(await readLocalSiteOptions(this.#config.projectDir));
  }

  /** What the pages are made of, to see when it changes. The build says which files beside the site belong to it. */
  async watched(): Promise<WatchedState> {
    const { siteDir, projectDir } = this.#config;
    // What fails here fails again for whoever opens a page, who is told.
    await this.build().catch(() => {});
    const directory = this.#directory(await readLocalSiteOptions(projectDir));
    const manifests = projectDir ? PROJECT_MANIFEST_FILENAMES.map((name) => join(projectDir, name)) : [];
    const [{ files, directories, revision, besideRevision }, ...manifestVersions] = await Promise.all([
      listSiteFiles(directory, this.#app.beside),
      ...manifests.map((path) => stat(path).then(({ mtimeMs, size }) => `${mtimeMs}-${size}`, () => "")),
    ]);
    const around = projectDir ? [resolve(projectDir)] : [];
    // The site's own may be replaced, as by a build that starts by deleting it. The one it is in sees that.
    if (around[0] !== siteDir) around.push(dirname(siteDir));
    return {
      directories: [...new Set([...around, ...directories])],
      // While there is no file at all, a build is under way and nothing is worth showing.
      revision: files.size === 0 ? null : [revision, besideRevision, ...manifestVersions].join(" "),
    };
  }

  #directory({ ignore }: LocalSiteOptions): SiteDirectory {
    const { siteDir, projectDir } = this.#config;
    return { siteDir, projectDir, ignore };
  }

  /** The app, or null when the site is none. What `site.build` writes is served as it is. */
  async #buildApp(options: LocalSiteOptions): Promise<LocalApp | null> {
    const { siteDir, onCompile } = this.#config;
    if (options.build || !(await holdsAppEntry(siteDir))) return null;
    const app = await this.#app.build(this.#directory(options), { ...this.#place(), spa: options.spa });
    if (!app) return null;

    const errors = app.result.ok ? [] : app.result.errors;
    const reported = errors.length > 0 ? JSON.stringify(errors) : "";
    if (reported !== this.#reportedErrors) {
      this.#reportedErrors = reported;
      onCompile?.(app.result.ok ? { ok: true } : { ok: false, errors });
    }
    return app;
  }

  /** The project's directory, and the site's in it as `site.dir` names it. A site from elsewhere is a project by itself. */
  #place(): { projectDir: string; dir: string } {
    const { siteDir, projectDir } = this.#config;
    const dir = projectDir === undefined ? null : relative(resolve(projectDir), siteDir).split(sep).join("/");
    if (dir === null || dir.startsWith("..")) return { projectDir: siteDir, dir: "" };
    return { projectDir: resolve(projectDir!), dir };
  }

  async #answerFromApp(
    { result, files }: LocalApp,
    route: string,
    options: LocalSiteOptions,
    served: ServedSettings,
  ): Promise<LocalResolvedSitePage | null> {
    const answers = siteRouteAnswers(route, { app: true });
    const built = result.ok ? result.files : new Map<string, Uint8Array>();
    const found = answers.files.find((file) => built.has(file.slice(1)) || (files.has(file.slice(1)) && !isCompiledSiteFile(file)));
    if (found) {
      const bytes = built.get(found.slice(1));
      const file = bytes ? { route: found, bytes } : await this.#readFile(found, options);
      return file && { ...served, ...fileAnswer(file, siteContentType(found, { app: false })) };
    }
    if (!answers.app) return null;

    const page = { ...served, pageId: "/", route: "/", contentType: SITE_PAGE_CONTENT_TYPE };
    if (result.ok) return { ...page, etag: etagOf(JSON.stringify(result.app)), app: result.app };
    const body = renderErrorPage(result.errors, await this.#sourcesOf(result.errors), this.#config.reloads);
    return { ...page, etag: etagOf(body), title: "Not built", body };
  }

  /** The text of each file that errors are about, by the path they have. */
  async #sourcesOf(errors: readonly SiteError[]): Promise<Map<string, string>> {
    const { projectDir } = this.#place();
    const sources = new Map<string, string>();
    for (const path of new Set(errors.map((error) => error.path))) {
      const text = await readFile(join(projectDir, path), "utf8").catch(() => null);
      if (text !== null) sources.set(path, text);
    }
    return sources;
  }

  /** The file that answers `route` of a site that is no app. */
  async #findFile(route: string, options: LocalSiteOptions): Promise<FoundFile | null> {
    for (const file of siteRouteAnswers(route, { app: false, spa: options.spa }).files) {
      const found = await this.#readFile(file, options);
      if (found) return found;
    }
    return null;
  }

  /** The file at `route`, straight from disk; null when the site has none there. */
  async #readFile(route: string, options: LocalSiteOptions): Promise<FoundFile | null> {
    const { siteDir, projectDir } = this.#config;
    const isProjectDir = projectDir !== undefined && resolve(projectDir) === siteDir;
    const path = route.slice(1);
    if (!path || isIgnoredSiteFile(path, options.ignore, { isProjectDir })) return null;
    const absolute = resolve(siteDir, path);
    if (!absolute.startsWith(`${siteDir}${sep}`)) return null;
    const isFile = await onceQuiet(async () => {
      const info = await stat(absolute).catch(() => null);
      return { found: info?.isFile() ?? false, changedAt: info?.ctimeMs ?? 0 };
    });
    return isFile ? { route, bytes: await readFile(absolute) } : null;
  }
}

/** Whether the directory has an app's entry. Asked for every request, so it looks only where one can be. */
function holdsAppEntry(siteDir: string): Promise<boolean> {
  return onceQuiet(async () => {
    const [names, info] = await Promise.all([readdir(siteDir).catch(() => []), stat(siteDir).catch(() => null)]);
    const found = findSiteAppEntry(names) !== null;
    // Without one, it may be on its way back: some editors save a file by replacing it.
    return { found, changedAt: found ? 0 : (info?.ctimeMs ?? 0) };
  });
}

type ServedSettings = Pick<
  LocalResolvedSitePage,
  "databaseName" | "cacheControl" | "viewerIsOwner" | "hideChrome" | "comments" | "presence" | "themeMode"
>;

function servedAs(siteName: string, viewerIsOwner: boolean, options: LocalSiteOptions): ServedSettings {
  return {
    databaseName: siteName,
    cacheControl: "no-store",
    viewerIsOwner,
    ...(options.hideChrome ? { hideChrome: true } : {}),
    ...(options.comments ? {} : { comments: false }),
    ...(options.presence ? {} : { presence: false }),
    ...(options.theme && options.theme !== "inherit" ? { themeMode: options.theme } : {}),
  };
}

function fileAnswer({ route, bytes }: FoundFile, contentType: string) {
  const answer = {
    pageId: route,
    route: route === "/index.html" ? "/" : route,
    contentType,
    etag: etagOf(bytes),
  };
  if (!isTextContentType(contentType)) return { ...answer, bodyBytes: new Uint8Array(bytes) };
  const body = new TextDecoder().decode(bytes);
  const title = contentType === SITE_PAGE_CONTENT_TYPE ? extractHtmlTitle(body) : undefined;
  return { ...answer, ...(title ? { title } : {}), body };
}

function etagOf(content: string | Uint8Array): string {
  return `"local-${createHash("sha256").update(content).digest("hex").slice(0, 32)}"`;
}

function isTextContentType(contentType: string): boolean {
  const mime = contentType.split(";", 1)[0]!;
  return mime.startsWith("text/") || ["application/javascript", "application/json", "application/xml", "image/svg+xml"].includes(mime);
}

function extractHtmlTitle(html: string): string | undefined {
  return /<title[^>]*>([^<]{1,200})<\/title>/i.exec(html)?.[1]?.trim() || undefined;
}
