import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import {
  FlamingoError,
  parseJsonc,
  parseToolDefinition,
  ProjectToolSpecSchema,
  RESERVED_TOOLS_COLLECTION,
  type ToolDefinition,
} from "@flamingo/protocol";
import type { FlamingoConnection } from "./connection.ts";
import { stableJson } from "./stable-json.ts";

/**
 * Database tools in a project directory: each tool is `<name>.js` (its source, one ES module)
 * next to `<name>.jsonc` (the rest of its definition: description, kind, input, output,
 * visibility). `flamingo sync` installs the tools that differ from the live database's (and with
 * `--prune` removes the ones the project lacks); `flamingo pull` writes them back.
 */

/** Read every tool in `dir` (`root` names files in errors). */
export async function loadProjectTools(root: string, dir: string): Promise<Record<string, ToolDefinition>> {
  const entries = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && !e.name.startsWith("."));
  const byName = new Map<string, { spec?: string; source?: string }>();
  for (const entry of entries) {
    const ext = extname(entry.name).toLowerCase();
    const kind = ext === ".js" ? "source" : ext === ".jsonc" || ext === ".json" ? "spec" : null;
    if (!kind) continue;
    const name = entry.name.slice(0, -ext.length);
    const files = byName.get(name) ?? {};
    if (files[kind]) {
      throw new FlamingoError("INVALID_QUERY", `Tool '${name}' has more than one ${kind === "spec" ? ".jsonc/.json" : ".js"} file in '${relative(root, dir)}/'.`);
    }
    files[kind] = join(dir, entry.name);
    byName.set(name, files);
  }

  const tools: Record<string, ToolDefinition> = {};
  for (const [name, files] of [...byName].sort(([a], [b]) => a.localeCompare(b))) {
    if (!files.spec || !files.source) {
      const missing = files.spec ? `${name}.js` : `${name}.jsonc`;
      throw new FlamingoError("INVALID_QUERY", `Tool '${name}' in '${relative(root, dir)}/' has no ${missing}.`, {
        hint: "Each tool is a pair: <name>.js (its source) and <name>.jsonc (description, kind, input, ...).",
      });
    }
    let raw: unknown;
    try {
      raw = parseJsonc(await readFile(files.spec, "utf8"), relative(root, files.spec));
    } catch (err) {
      throw new FlamingoError("INVALID_QUERY", err instanceof Error ? err.message : String(err));
    }
    const spec = ProjectToolSpecSchema.safeParse(raw);
    if (!spec.success) {
      const issues = spec.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      throw new FlamingoError("INVALID_QUERY", `Invalid tool spec '${relative(root, files.spec)}': ${issues}`);
    }
    tools[name] = parseToolDefinition(name, { ...spec.data, source: await readFile(files.source, "utf8") });
  }
  return tools;
}

/** Every tool the live database holds (its whole definition), by name. */
export async function listLiveTools(connection: FlamingoConnection, databaseId: string): Promise<Map<string, unknown>> {
  const live = new Map<string, unknown>();
  let cursor: string | null = null;
  do {
    const page = (await connection.call("records_query", {
      databaseId,
      collection: RESERVED_TOOLS_COLLECTION,
      limit: 100,
      cursor,
    })) as { records: Array<{ id: string; data: unknown }>; nextCursor: string | null };
    for (const record of page.records) live.set(record.id, record.data);
    cursor = page.nextCursor;
  } while (cursor);
  return live;
}

export interface ToolSyncPlan {
  install: Array<{ name: string; tool: ToolDefinition }>;
  unchanged: string[];
  remove: string[];
}

/** What `flamingo sync` changes: tools that differ (all with `force`), and with `prune` live tools the project lacks. */
export function planToolSync(
  project: Record<string, ToolDefinition>,
  live: Map<string, unknown>,
  options: { force?: boolean; prune?: boolean },
): ToolSyncPlan {
  const plan: ToolSyncPlan = { install: [], unchanged: [], remove: [] };
  for (const [name, tool] of Object.entries(project)) {
    const current = live.has(name) ? liveDefinition(name, live.get(name)) : null;
    if (!options.force && current && stableJson(current) === stableJson(tool)) plan.unchanged.push(name);
    else plan.install.push({ name, tool });
  }
  // `Object.hasOwn`, not `in`: tool names like `constructor` are valid, and `in` sees inherited members.
  if (options.prune) plan.remove = [...live.keys()].filter((name) => !Object.hasOwn(project, name)).sort();
  return plan;
}

/** Install and remove what `plan` says. */
export async function applyToolSync(connection: FlamingoConnection, databaseId: string, plan: ToolSyncPlan): Promise<void> {
  for (const { name, tool } of plan.install) {
    await connection.call("tools_manage", { databaseId, action: "install", name, tool });
  }
  for (const name of plan.remove) {
    await connection.call("tools_manage", { databaseId, action: "remove", name });
  }
}

/** Write the live database's tools into `dir` (`<name>.js` + `<name>.jsonc`); returns their names. */
export async function writeProjectTools(dir: string, live: Map<string, unknown>): Promise<string[]> {
  const names: string[] = [];
  await mkdir(dir, { recursive: true });
  for (const [name, data] of [...live].sort(([a], [b]) => a.localeCompare(b))) {
    const tool = liveDefinition(name, data);
    if (!tool) continue;
    const { source, ...spec } = tool;
    await writeFile(join(dir, `${name}.js`), source, "utf8");
    await writeFile(join(dir, `${name}.jsonc`), formatToolJsonc(name, spec), "utf8");
    names.push(name);
  }
  return names;
}

function formatToolJsonc(name: string, spec: Omit<ToolDefinition, "source">): string {
  const header = [
    `// Database tool: flamingo:tools/${name} (its source is ${name}.js, an ES module: export default async (input, ctx) => result).`,
    '// kind: "query" (reads), "mutation" (reads and writes, no network; runs again if what it read changed), "action" (also calls outside APIs).',
  ].join("\n");
  return `${header}\n${JSON.stringify(spec, null, 2)}\n`;
}

/** A live tool document's definition, or `null` if it is not a valid tool. */
function liveDefinition(name: string, data: unknown): ToolDefinition | null {
  try {
    return parseToolDefinition(name, data);
  } catch {
    return null;
  }
}
