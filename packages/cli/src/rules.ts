import { readFile } from "node:fs/promises";

/** Read a local Security Rules source file (`flamingo.rules`). */
export async function readRulesFile(path: string): Promise<string> {
  return readFile(path, "utf8");
}
