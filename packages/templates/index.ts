/// <reference path="./virtual-modules.d.ts" />
import type { SiteTemplate } from "@flamingo/protocol";
import { TEMPLATES as BUNDLED } from "virtual:flamingo-templates";

/**
 * The repository's `templates/`, as they were at the commit this Worker was built from. The list is
 * a few hundred bytes and always loaded; each template's Git objects load only when it is imported.
 */
export interface TemplateVersion extends SiteTemplate {
  /** The directory under `templates/`: what identifies the template from one version to the next. */
  readonly name: string;
  /** The commit `git subtree split` made of the template's own history: its version. */
  readonly commit: string;
  /** A Git packfile holding that commit and everything it reaches. */
  pack(): Promise<Uint8Array>;
}

export const TEMPLATES: readonly TemplateVersion[] = BUNDLED.map(({ name, title, description, commit, pack }) => ({
  name,
  title,
  description,
  commit,
  pack: async () => Uint8Array.from(atob((await pack()).default), (char) => char.charCodeAt(0)),
}));
