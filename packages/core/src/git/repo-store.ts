import type { GitObject, GitObjectReader, GitObjectType } from "./objects.ts";

export interface GitRef {
  name: string;
  oid: string;
}

export interface GitRefUpdateCommand {
  oldOid: string;
  newOid: string;
  refName: string;
}

export interface GitRefUpdateResult {
  refName: string;
  ok: boolean;
  error?: string;
}

/**
 * Where a repository's refs and objects are kept: the seam that lets Cloudflare Workers,
 * self-hosted `workerd` and the `@flamingo/emulator` share the same Git protocol code.
 *
 * Every stored object's links are stored too, so finding an object means having all it leads to.
 */
export interface GitRepoStore extends GitObjectReader {
  /** Symbolic HEAD target ref (e.g. `"refs/heads/main"`). */
  getHead(): Promise<string>;
  /** All stored refs (e.g. `refs/heads/*`, `refs/tags/*`). */
  listRefs(): Promise<GitRef[]>;
  /** The type of a stored object without reading its content, or `null` if absent. */
  objectType(oid: string): Promise<GitObjectType | null>;
  /** Persist parsed Git objects (idempotent by OID). */
  putObjects(objects: readonly GitObject[]): Promise<void>;
  /** Apply ref updates as `planRefUpdates` decides against the refs stored at that moment. */
  applyRefUpdates(
    commands: readonly GitRefUpdateCommand[],
    options?: { atomic?: boolean },
  ): Promise<GitRefUpdateResult[]>;
}
