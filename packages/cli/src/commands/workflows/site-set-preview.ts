import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { FlamingoError, MAX_SITE_PREVIEW_BYTES } from "@flamingo/protocol";
import { printJson, requireSiteId, type CliCommand } from "../../cli-command.ts";
import { printCommandDryRun } from "./shared.ts";

/** Reads the screenshot, unless it is larger than any server accepts. */
async function readScreenshot(path: string): Promise<Buffer> {
  const { size } = await stat(path);
  if (size > MAX_SITE_PREVIEW_BYTES) {
    throw new FlamingoError("ASSET_TOO_LARGE", `'${path}' has ${size} bytes; a site preview is limited to ${MAX_SITE_PREVIEW_BYTES} (2 MiB).`, {
      details: { sizeBytes: size, maxBytes: MAX_SITE_PREVIEW_BYTES },
      hint: "Take a screenshot of the first screen only: npx @semistrict/flamingo dev preview --full-page false --out preview.png",
    });
  }
  return readFile(path);
}

export const siteSetPreviewCommand: CliCommand = {
  path: ["site", "set-preview"],
  category: "Hosted Sites",
  summary: "Make a screenshot (PNG) the site's preview image on the Console's home page",
  supportsDryRun: true,
  description: [
    "Shortcut for site_manage({ action: 'set_preview', siteId, contentBase64 }). The image is shown instead of one the server renders, and works on servers that cannot render pages. The Console shows its top, 16:10; a desktop screenshot (1280 pixels wide) fits best.",
    "Submit a new one after a deploy that changes how the site looks: until then, a server with a browser renders its own, and any other shows the last image.",
    `Everyone who can open the site sees the image: take it with sample data, as 'dev preview' does, or as a plain member: site preview --as-roles '["member"]'.`,
    "Example: npx @semistrict/flamingo dev preview --out preview.png && npx @semistrict/flamingo site set-preview preview.png",
  ].join("\n\n"),
  positionals: [{ name: "file" }],
  async run(ctx, { positionals: [file], options }) {
    const image = await readScreenshot(resolve(ctx.cwd, file!));
    if (options["dry-run"] === true) {
      const payload = { action: "set_preview", file, sizeBytes: image.byteLength };
      printCommandDryRun(ctx, "site set-preview", "site_manage", payload, { requiresSiteId: true, validateSchema: false });
      return;
    }
    const siteId = await requireSiteId(ctx);
    const connection = await ctx.connect();
    printJson(
      ctx.io,
      await connection.call("site_manage", { action: "set_preview", siteId, contentBase64: image.toString("base64") }),
    );
  },
};
