import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildSiteApp, buildTools } from "@flamingo/site-build";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeEditorTypes } from "./editor-types.ts";

let project: string;

beforeEach(async () => {
  project = await realpath(await mkdtemp(join(tmpdir(), "flamingo-editor-types-")));
});
afterEach(() => rm(project, { recursive: true, force: true }));

async function write(files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(project, path)), { recursive: true });
    await writeFile(join(project, path), text);
  }
}

const exists = (path: string) => stat(join(project, path)).then(() => true, () => false);

/** What TypeScript says of the project, a line for each error. */
function typeErrors(): Promise<string[]> {
  const require = createRequire(import.meta.url);
  const tsc = join(dirname(require.resolve("typescript/package.json")), "bin/tsc");
  return new Promise((resolve) => {
    execFile(process.execPath, [tsc, "-p", project, "--pretty", "false"], { cwd: project }, (_, stdout) =>
      resolve(stdout.split("\n").filter(Boolean)),
    );
  });
}

describe("writeEditorTypes", () => {
  it("gives a TypeScript project all its types, without node_modules", async () => {
    await write({
      "bindings/tracker.ts": "export default class Tracker {\n  declare private env: BindingEnv;\n  count(): number { return this.env.CALLER.roles.length; }\n}\n",
      "lib/label.ts": "export const label = (title?: string): string => title ?? 'None';\n",
      "site/logo.svg": "<svg/>",
      "site/app.css": "",
      "site/app.tsx": `import { useState } from "react";
import { createPortal } from "react-dom";
import { Button, useEnv, useLive } from "flamingo/react";
import type Tracker from "@/bindings/tracker.ts";
import { label } from "@/lib/label";
import logo from "./logo.svg";
import "./app.css";

export default function App() {
  const [open, setOpen] = useState(false);
  const { records } = useLive<{ title: string }>("items");
  const tracker = useEnv<{ TRACKER: Tracker }>().TRACKER;
  const title: string | undefined = records[0]?.data.title;
  return (
    <Button variant="outline" onClick={() => setOpen(!open)}>
      <img src={logo} alt={label(title)} />
      {createPortal(tracker.count(), document.body)}
    </Button>
  );
}
`,
    });
    expect(await writeEditorTypes(project, undefined)).toEqual(["tsconfig.json"]);
    expect(await typeErrors()).toEqual([]);

    await write({ "site/app.tsx": `import { Button } from "flamingo/react";\nexport default () => <Button variant="loud" />;\n` });
    expect(await typeErrors()).toEqual([expect.stringMatching(/^site\/app\.tsx\(2,\d+\): error .*"loud"/)]);
  });

  it("keeps the project's own tsconfig.json, and out of Git what it writes", async () => {
    await write({ "site/app.tsx": "", "tsconfig.json": "{}" });
    expect(await writeEditorTypes(project, undefined)).toEqual([]);
    expect(await readFile(join(project, "tsconfig.json"), "utf8")).toBe("{}");
    expect(await readFile(join(project, ".flamingo/.gitignore"), "utf8")).toBe("*\n");
  });

  it("writes a file again only when it has changed", async () => {
    await write({ "site/app.jsx": "" });
    expect(await writeEditorTypes(project, undefined)).toEqual([]);
    expect(await exists("tsconfig.json")).toBe(false);
    const react = join(project, ".flamingo/types/react/index.d.ts");
    const { mtimeMs } = await stat(react);
    await write({ ".flamingo/tsconfig.json": "of an earlier release" });
    await writeEditorTypes(project, { schemaVersion: 1, site: { dir: "site" } });
    expect((await stat(react)).mtimeMs).toBe(mtimeMs);
    expect(await readFile(join(project, ".flamingo/tsconfig.json"), "utf8")).toContain('"@/*"');
  });

  it("writes nothing for a site that is no app of built-in React", async () => {
    await write({ "site/index.html": "" });
    await writeEditorTypes(project, undefined);
    await write({ "site/app.jsx": "" });
    await writeEditorTypes(project, { schemaVersion: 1, site: { build: "vite build" } });
    expect(await exists(".flamingo")).toBe(false);
  });

  it("types routes from files, whose tree is generated", async () => {
    await write({
      "pages/__root.tsx": `import { createRootRoute, Outlet } from "flamingo/router";\nexport const Route = createRootRoute({ component: () => <Outlet /> });\n`,
      "pages/items.$id.tsx": `import { createFileRoute, Link } from "flamingo/router";
export const Route = createFileRoute("/items/$id")({ component: Item });
function Item() {
  const { id } = Route.useParams();
  return <Link to="/items/$id" params={{ id }}>{id.toUpperCase()}</Link>;
}
`,
    });
    await writeEditorTypes(project, { schemaVersion: 1, site: { dir: "pages" } });
    const paths = new Set(["__root.tsx", "items.$id.tsx"]);
    const { routeTree } = await buildSiteApp({ projectDir: project, dir: "pages", paths, tools: await buildTools() });
    await write({ ".flamingo/site/routeTree.gen.ts": routeTree!.replaceAll("'./", "'../../") });
    expect(await typeErrors()).toEqual([]);

    await write({ "pages/items.$id.tsx": `import { createFileRoute, Link } from "flamingo/router";
export const Route = createFileRoute("/items/$id")({ component: () => <Link to="/nowhere">Go</Link> });
` });
    expect((await typeErrors())[0]).toMatch(/^pages\/items\.\$id\.tsx\(2,\d+\): error .*nowhere/);
  });
});
