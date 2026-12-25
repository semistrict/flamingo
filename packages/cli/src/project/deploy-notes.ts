import { existsSync } from "node:fs";
import type { OrgOverview } from "@flamingo/protocol";
import type { CliIo } from "../cli-command.ts";
import { projectDataDir } from "./local-emulator.ts";

/** What `flamingo deploy` tells people about a site besides that it is live. */

/** The sentence to pass on with the link: who it opens for. */
export function whoCanOpen(org: Pick<OrgOverview, "name" | "temporary">): string {
  return org.temporary
    ? `Anyone signed in to ${org.name} can open this. That is a temporary workspace: claim it before you share the link.`
    : `Anyone signed in to ${org.name} can open this.`;
}

/** Advice for a project that no `flamingo dev` or `dev preview` has served on this machine; null once one has. */
export async function unseenProjectNote(projectDir: string, env: CliIo["env"]): Promise<string | null> {
  if (existsSync(await projectDataDir(projectDir, env))) return null;
  return "This project was never served on this machine, so nobody has looked at its pages yet. Run 'npx @semistrict/flamingo dev' to open them locally, or 'npx @semistrict/flamingo dev preview' for a screenshot, before you deploy.";
}
