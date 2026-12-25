/**
 * Writes `ICON_NAMES` in `packages/core`, the icons a site can import, by the installed lucide-react.
 * Run it after an update of that: `node scripts/write-icon-names.ts`.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { iconNames } from "./build/icons.ts";

const WIDTH = 110;
const lines: string[] = [""];
for (const name of iconNames()) {
  const line = lines.at(-1)!;
  if (line.length + name.length >= WIDTH) lines.push(name);
  else lines[lines.length - 1] = line ? `${line} ${name}` : name;
}

writeFileSync(
  resolve(import.meta.dirname, "../../core/src/site-app/icon-names.ts"),
  `/**
 * The icons a site can import as \`flamingo/icons/<name>\`: those of lucide-react, by its files.
 * Written by \`packages/react/scripts/write-icon-names.ts\`; its test says when that is due.
 */
export const ICON_NAMES: ReadonlySet<string> = new Set(
  \`
${lines.join("\n")}
\`
    .trim()
    .split(/\\s+/),
);
`,
);
