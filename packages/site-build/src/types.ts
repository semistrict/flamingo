import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { FlamingoError, type SiteError } from "@flamingo/protocol";
import type { BuildTools } from "./tools.ts";

/** `pages/index.tsx(3,5): error TS2322: Type 'string' is not assignable to type 'number'.` */
const ERROR = /^(?:(.+?)\((\d+),(\d+)\): )?error (TS\d+: .+)$/;

/** After so much, the rest of a message is about ever smaller parts of the types. */
const MAX_MESSAGE = 300;

/** What TypeScript finds wrong in the project at `dir`, as its `tsconfig.json` has it checked. */
export async function typeErrors(dir: string, tools: BuildTools): Promise<SiteError[]> {
  const typescript = dirname(createRequire(join(tools.dir, "package.json")).resolve("typescript/package.json"));
  const { code, output } = await new Promise<{ code: unknown; output: string }>((resolve) => {
    execFile(process.execPath, [join(typescript, "bin", "tsc"), "--noEmit", "--pretty", "false"], { cwd: dir, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ code: err?.code ?? 0, output: stdout + stderr }),
    );
  });
  const errors: SiteError[] = [];
  for (const line of output.split("\n")) {
    const [, path, row, column, message] = ERROR.exec(line.trimEnd()) ?? [];
    if (message) errors.push({ path: path ?? "tsconfig.json", ...(row ? { line: Number(row), column: Number(column) } : {}), message });
    // More about the error before it.
    else if (line.startsWith(" ") && errors.length > 0 && errors.at(-1)!.message.length < MAX_MESSAGE) errors.at(-1)!.message += ` ${line.trim()}`;
  }
  if (code !== 0 && errors.length === 0) {
    throw new FlamingoError("INTERNAL_ERROR", `TypeScript could not check the site's types: ${output.trim().slice(-2_000) || `it ended with ${String(code)}`}`);
  }
  return errors;
}
