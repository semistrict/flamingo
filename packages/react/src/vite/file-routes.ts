import type { Generator } from "@tanstack/router-generator";

const ROUTER = "flamingo/router";
/** What TanStack's own tools call the router. */
const TANSTACK_ROUTER = "@tanstack/react-router";
/** The page around all others. */
const ROOT = /^__root\.[jt]sx?$/;
/** How the generator has a route tree import it. */
const ROOT_IMPORT = /^import \{ Route as rootRouteImport \} from .+$/m;
/** The module an app gets its routes from, whose file is generated. */
const ROUTE_TREE = /^(?:\.{1,2}\/)+routeTree\.gen(?:\.[jt]s)?$/;

export interface FileRoutesOptions {
  /** The directory that holds a file for each page. */
  pages: string;
  /** The file to write the route tree to, which the app imports as `./routeTree.gen`. */
  routeTree: string;
}

/** The parts of a Vite plugin it has, so that its types need no Vite. */
export interface FileRoutes {
  name: string;
  enforce: "pre";
  config(): object;
  configResolved(): Promise<void>;
  watchChange(id: string, change: { event: "create" | "update" | "delete" }): Promise<void>;
  resolveId(id: string): string | null;
}

/**
 * Routes from the names of the files in `pages`, as TanStack Router has it. Its generator and code
 * splitter do the work; this has them know the router as `flamingo/router`, leave the project's own
 * files as they are, do without a root route, and fail the build where they would only print what is wrong.
 */
export async function fileRoutes({ pages, routeTree }: FileRoutesOptions): Promise<object[]> {
  const [{ Generator, getConfig }, { tanStackRouterCodeSplitter }, { join, resolve }, { readdir, readFile, writeFile }] = await Promise.all([
    import("@tanstack/router-generator"),
    import("@tanstack/router-plugin/vite"),
    import("node:path"),
    import("node:fs/promises"),
  ]);
  const directory = resolve(pages);
  const tree = resolve(routeTree);
  const options = {
    target: "react",
    routesDirectory: directory,
    generatedRouteTree: tree,
    autoCodeSplitting: true,
    disableLogging: true,
    enableRouteTreeFormatting: false,
  } as const;
  const context = { routesByFile: new Map() } as { routesByFile: ReturnType<Generator["getRoutesByFileMap"]> };

  const withRoot = () => new Generator({ config: getConfig(options, directory), root: directory, writeRouteFiles: false });
  /** For pages with nothing around them: the generator has to read a root route, so it reads one that no file has. */
  const withoutRoot = async () => {
    const root = join(directory, "__root.tsx");
    const virtualRouteConfig = { type: "root" as const, file: "__root.tsx", children: [{ type: "physical" as const, directory: ".", pathPrefix: "" }] };
    return new Generator({
      config: getConfig({ ...options, virtualRouteConfig }, directory),
      root: directory,
      writeRouteFiles: false,
      fs: await filesWith(root, "export const Route = createRootRoute();"),
    });
  };
  const hasRoot = async () => (await readdir(directory)).some((name) => ROOT.test(name));
  let current: { hasRoot: boolean; generator: Generator } | undefined;

  const generate = async (change?: Parameters<Generator["run"]>[0]) => {
    const isWithRoot = await hasRoot();
    if (current?.hasRoot !== isWithRoot) {
      current = { hasRoot: isWithRoot, generator: isWithRoot ? withRoot() : await withoutRoot() };
      // It has read nothing yet.
      change = undefined;
    }
    const { generator } = current;
    await generator.run(change).catch((err: Error) => {
      throw routeError(err);
    });
    context.routesByFile = generator.getRoutesByFileMap();
    const without = await filesWithoutRoute(directory, context.routesByFile);
    if (without.length > 0) throw new AggregateError(without, without[0]!.message);
    const text = await readFile(tree, "utf8");
    // Its types belong to the module that the app imports the router from.
    let named = text.replaceAll(`'${TANSTACK_ROUTER}'`, `'${ROUTER}'`);
    if (!isWithRoot) named = named.replace(ROOT_IMPORT, `import { createRootRoute } from '${ROUTER}'\n\nconst rootRouteImport = createRootRoute()`);
    if (named !== text) await writeFile(tree, named);
  };
  const routes: FileRoutes = {
    name: "flamingo:file-routes",
    enforce: "pre",
    config: () => ({ resolve: { alias: { [TANSTACK_ROUTER]: ROUTER } } }),
    configResolved: () => generate(),
    watchChange: (path, { event }) => generate({ path, type: event }),
    resolveId: (id) => (ROUTE_TREE.test(id) ? tree : null),
  };
  return [routes, tanStackRouterCodeSplitter(options, context)];
}

type GeneratorFiles = NonNullable<ConstructorParameters<typeof Generator>[0]["fs"]>;

/** The files on disk, and at `path` one that is not there, which reads as `content`. */
async function filesWith(path: string, content: string): Promise<GeneratorFiles> {
  const { chmod, chown, readFile, rename, stat, writeFile } = await import("node:fs/promises");
  const NEVER_CHANGES = { mtimeMs: 0n, mode: 0o444, uid: 0, gid: 0 };
  const statOf: GeneratorFiles["stat"] = async (file) => {
    if (file === path) return NEVER_CHANGES;
    const { mtimeMs, mode, uid, gid } = await stat(file, { bigint: true });
    return { mtimeMs, mode: Number(mode), uid: Number(uid), gid: Number(gid) };
  };
  return {
    stat: statOf,
    chmod,
    chown,
    rename,
    writeFile,
    async readFile(file) {
      if (file === path) return { stat: NEVER_CHANGES, fileContent: content };
      try {
        return { stat: await statOf(file), fileContent: await readFile(file, "utf8") };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return "file-not-existing";
        throw err;
      }
    },
  };
}

/** An error about a file, as Vite and Rolldown have them: `loc` counts columns from 0. */
interface FileError extends Error {
  id?: string;
  loc?: { file: string; line: number; column: number };
  hint?: string;
}

/** What the generator says went wrong, which names files only in its text. */
function routeError(err: Error): FileError {
  const [, file, reason, line, column] = /^Error transforming route file (.+?): (?:\w*Error: )?([^]+?)(?: \((\d+):(\d+)\))?$/.exec(err.message) ?? [];
  if (file) {
    const loc = line ? { file, line: Number(line), column: Number(column) } : undefined;
    return Object.assign(new Error(reason, { cause: err }), { id: file, loc });
  }
  const [first, second] = /Conflicting files:\s*([^]+)/.exec(err.message)?.[1]?.trim().split(/\s*\n\s*/) ?? [];
  if (!first || !second) return err;
  return Object.assign(new Error(`This file and ${second} are the same route.`, { cause: err }), { id: first, hint: "Delete or rename one of them." });
}

/** The files in `directory` that would make no route, without anything saying so. */
async function filesWithoutRoute(directory: string, routes: { has(file: string): boolean }): Promise<FileError[]> {
  const [{ readdir }, { join, sep }] = await Promise.all([import("node:fs/promises"), import("node:path")]);
  const files = (await readdir(directory, { recursive: true })).filter(
    (file) => /\.[jt]sx?$/.test(file) && !/\.d\.ts$|\.lazy\.\w+$/.test(file) && !file.split(sep).some((name) => name.startsWith("-")),
  );
  return files
    .map((file) => join(directory, file))
    .filter((file) => !routes.has(file))
    .map((file) =>
      Object.assign(new Error("This file is among the pages and makes none: it does not export one named 'Route'."), {
        id: file,
        hint: "Write 'export const Route = createFileRoute(\"/path\")({ component: Page })'. Move a file that is no page to another directory, such as components/, and import it as '@/components/<name>'.",
      }),
    );
}
