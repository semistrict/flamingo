import type { Generator } from "@tanstack/router-generator";

const ROUTER = "flamingo/router";
/** What TanStack's own tools call the router. */
const TANSTACK_ROUTER = "@tanstack/react-router";
/** The module an app gets its routes from, whose file is generated. */
const ROUTE_TREE = /^(?:\.{1,2}\/)+routeTree\.gen(?:\.[jt]s)?$/;

export interface FileRoutesOptions {
  /** The site's directory, whose `routes/` holds a file for each route. */
  site: string;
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
 * Routes from the names of the files in `routes/`, as TanStack Router has it. Its generator and code
 * splitter do the work; this has them know the router as `flamingo/router`, leave the project's own
 * files as they are, and fail the build where they would only print what is wrong.
 */
export async function fileRoutes({ site, routeTree }: FileRoutesOptions): Promise<object[]> {
  const [{ Generator, getConfig }, { tanStackRouterCodeSplitter }, { resolve }, { readFile, writeFile }] = await Promise.all([
    import("@tanstack/router-generator"),
    import("@tanstack/router-plugin/vite"),
    import("node:path"),
    import("node:fs/promises"),
  ]);
  const tree = resolve(routeTree);
  const options = {
    target: "react",
    routesDirectory: resolve(site, "routes"),
    generatedRouteTree: tree,
    autoCodeSplitting: true,
    disableLogging: true,
    enableRouteTreeFormatting: false,
  } as const;
  const context = { routesByFile: new Map() } as { routesByFile: ReturnType<Generator["getRoutesByFileMap"]> };
  const generator = new Generator({ config: getConfig(options, resolve(site)), root: resolve(site), writeRouteFiles: false });

  const generate = async (change?: Parameters<Generator["run"]>[0]) => {
    await generator.run(change).catch((err: Error) => {
      throw routeError(err);
    });
    context.routesByFile = generator.getRoutesByFileMap();
    const without = await filesWithoutRoute(options.routesDirectory, context.routesByFile);
    if (without.length > 0) throw new AggregateError(without, without[0]!.message);
    const text = await readFile(tree, "utf8");
    // Its types belong to the module that the app imports the router from.
    const named = text.replaceAll(`'${TANSTACK_ROUTER}'`, `'${ROUTER}'`);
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

/** The files in `routes/` that would make no route, without anything saying so. */
async function filesWithoutRoute(directory: string, routes: { has(file: string): boolean }): Promise<FileError[]> {
  const [{ readdir }, { join, sep }] = await Promise.all([import("node:fs/promises"), import("node:path")]);
  const files = (await readdir(directory, { recursive: true })).filter(
    (file) => /\.[jt]sx?$/.test(file) && !/\.d\.ts$|\.lazy\.\w+$/.test(file) && !file.split(sep).some((name) => name.startsWith("-")),
  );
  return files
    .map((file) => join(directory, file))
    .filter((file) => !routes.has(file))
    .map((file) =>
      Object.assign(new Error("This file makes no route: it does not export one named 'Route'."), {
        id: file,
        hint: "Write 'export const Route = createFileRoute(\"/path\")({ component: Page })'. Start the name of a file that is no route with '-', or move it out of routes/.",
      }),
    );
}
