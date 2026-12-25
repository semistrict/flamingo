import type { FlamingoSite } from "@flamingo/client";
import type { Object3D } from "three";
import { parseModel, readModel } from "./load-model.ts";

/** A file, or a field of a record that has one: `{ "$asset": "ast_…", "url": "…" }`. */
export type ModelSource = string | Blob | { readonly $asset: string; readonly url: string };

interface Load {
  model: Promise<Object3D>;
  /** Its bytes did not come, which another try may mend. A file that is no model stays none. */
  unread: boolean;
}

const loads = new Map<string | Blob, Load>();

/** The model in a file, which is read once for all who show it. */
export function sharedModel(site: Pick<FlamingoSite, "readFile">, src: ModelSource): Promise<Object3D> {
  // An asset has another URL each time its record is read, and is the same file.
  const [key, file] = typeof src === "string" || src instanceof Blob ? [src, src] : [src.$asset, src.url];
  let load = loads.get(key);
  if (!load) {
    load = startLoad(site, file);
    loads.set(key, load);
  } else if (load.unread) {
    // React asks again to learn how it ended, so a failure is forgotten only once it was handed over:
    // before that, each answer would be a new load, without end.
    setTimeout(() => loads.delete(key));
  }
  return load.model;
}

function startLoad(site: Pick<FlamingoSite, "readFile">, file: string | Blob): Load {
  const bytes = readModel(site, file);
  const load: Load = { model: bytes.then(parseModel), unread: false };
  bytes.catch(() => (load.unread = true));
  return load;
}
