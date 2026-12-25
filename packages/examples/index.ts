/// <reference path="./virtual-modules.d.ts" />
import { EXAMPLES as BUNDLED } from "virtual:flamingo-examples";

/**
 * The repository's `examples/`, as they were at the commit this Worker was built from. The list is
 * a few hundred bytes and always loaded; each example's Git objects load only when it is imported.
 */
export interface ExampleVersion {
  /** The directory under `examples/`: what identifies the example from one version to the next. */
  readonly name: string;
  readonly title: string;
  /** The commit `git subtree split` made of the example's own history: its version. */
  readonly commit: string;
  /** A Git packfile holding that commit and everything it reaches. */
  pack(): Promise<Uint8Array>;
}

export const EXAMPLES: readonly ExampleVersion[] = BUNDLED.map(({ name, title, commit, pack }) => ({
  name,
  title,
  commit,
  pack: async () => Uint8Array.from(atob((await pack()).default), (char) => char.charCodeAt(0)),
}));
