import { writeFile } from "node:fs/promises";
import { extname } from "node:path";
import type { SitePreviewResult } from "@flamingo/protocol";
import { printJson, type CliContext } from "../../cli-command.ts";

/** `page.png` → `page-1.png`, for the screenshot taken by the first `screenshot` action. */
export function stepScreenshotPath(outPath: string, step: number): string {
  const extension = extname(outPath);
  return `${outPath.slice(0, outPath.length - extension.length)}-${step}${extension}`;
}

/** Print what a preview found, with its screenshots written next to `outPath` rather than printed. */
export async function emitPreview(ctx: CliContext, preview: SitePreviewResult, outPath: string | undefined): Promise<void> {
  const save = async (base64: string, path: string | undefined) => {
    const bytes = Buffer.from(base64, "base64");
    if (path !== undefined) await writeFile(path, bytes);
    return { screenshotBytes: bytes.byteLength, ...(path !== undefined ? { savedTo: path } : {}) };
  };
  const { screenshotBase64, steps, ...meta } = preview;
  const savedSteps = await Promise.all(
    (steps ?? []).map(async ({ screenshotBase64: step, ...stepMeta }, index) => ({
      ...stepMeta,
      ...(await save(step, outPath && stepScreenshotPath(outPath, index + 1))),
    })),
  );
  printJson(ctx.io, {
    ...meta,
    ...(await save(screenshotBase64, outPath)),
    ...(savedSteps.length > 0 ? { steps: savedSteps } : {}),
  });
}
