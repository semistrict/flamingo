import { doNames, FlamingoError, type AuthContext, type SubmittedSitePreview } from "@flamingo/protocol";
import { assetStore } from "../asset-store.ts";
import type { Env } from "../env.ts";
import { authorizedCatalog } from "../site-catalog.ts";
import { decodePreviewImage } from "./preview-image.ts";

/**
 * Store a screenshot a site owner took themselves as the site's preview image. It is shown instead
 * of a rendered one until the site or the organization's theme changes, and on servers with no
 * browser until the next one is submitted.
 */
export async function submitSitePreview(
  env: Env,
  auth: AuthContext,
  input: { siteId: string; contentBase64: string },
): Promise<SubmittedSitePreview> {
  const { siteId } = input;
  const org = await authorizedCatalog(env, auth, "site:manage", [siteId]);
  const image = decodePreviewImage(input.contentBase64);
  const [state, target] = await Promise.all([
    org.getDatabaseSitePreviewState(siteId),
    env.DATABASE_DO.getByName(doNames.site(auth.orgId, siteId)).sitePreviewObject("submitted"),
  ]);
  if (!state?.expectedPreviewVersion) {
    throw new FlamingoError("NOT_FOUND", `Site '${siteId}' has no page to show a preview of yet.`, {
      hint: "Deploy the site first (`npx @semistrict/flamingo deploy` or `git push`), then submit its preview.",
    });
  }
  await assetStore(env).put(target.ref, image.bytes, { contentType: "image/png" });
  const updatedAt = new Date().toISOString();
  await org.setDatabaseSitePreview({
    databaseId: siteId,
    objectKey: target.ref.objectKey,
    keyId: target.keyId,
    previewVersion: state.expectedPreviewVersion,
    source: "submitted",
    updatedAt,
  });
  return { siteId, width: image.width, height: image.height, sizeBytes: image.bytes.byteLength, updatedAt };
}
