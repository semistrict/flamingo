/// <reference path="./virtual-modules.d.ts" />
import type { SiteBuildSettings, SiteTemplate } from "@flamingo/protocol";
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
  /** What that commit's site is built to; null when its files are served as they are. */
  build(): Promise<{ settings: SiteBuildSettings; files: Array<{ path: string; content: Uint8Array }> } | null>;
}

export const TEMPLATES: readonly TemplateVersion[] = BUNDLED.map(({ name, title, description, commit, pack, build }) => ({
  name,
  title,
  description,
  commit,
  pack: async () => fromBase64((await pack()).default),
  build: async () => {
    const { default: built } = await build();
    return built && { settings: built.settings, files: built.files.map(({ path, content }) => ({ path, content: fromBase64(content) })) };
  },
}));

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}
