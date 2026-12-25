import type { FlamingoSite } from "@flamingo/client";
import type { Object3D } from "three";
import { loadModel } from "./load-model.ts";

/** A file, or a field of a record that has one: `{ "$asset": "ast_…", "url": "…" }`. */
export type ModelSource = string | Blob | { readonly $asset: string; readonly url: string };

const models = new Map<string | Blob, Promise<Object3D>>();

/** The model in a file, which is read once for all who show it. */
export function sharedModel(site: Pick<FlamingoSite, "readFile">, src: ModelSource): Promise<Object3D> {
  // An asset has another URL each time its record is read, and is the same file.
  const [key, file] = typeof src === "string" || src instanceof Blob ? [src, src] : [src.$asset, src.url];
  let model = models.get(key);
  if (!model) {
    model = loadModel(site, file);
    models.set(key, model);
    // The next one to show it tries again.
    model.catch(() => setTimeout(() => models.delete(key)));
  }
  return model;
}
