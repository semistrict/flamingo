import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseJsonc, PROJECT_MANIFEST_FILENAMES } from "@flamingo/protocol";

export interface ManifestObject {
  filename: string;
  rawText: string;
  obj: Record<string, unknown>;
}

/** The project's `flamingo.jsonc`, or null when it has none that can be read. */
export async function readManifestObject(projectDir: string): Promise<ManifestObject | null> {
  for (const filename of PROJECT_MANIFEST_FILENAMES) {
    const abs = join(projectDir, filename);
    if (!existsSync(abs)) continue;
    try {
      const rawText = await readFile(abs, "utf8");
      const parsed = parseJsonc(rawText, filename);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { filename, rawText, obj: parsed as Record<string, unknown> };
      }
    } catch {
      return null;
    }
  }
  return null;
}
