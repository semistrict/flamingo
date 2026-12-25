import { startEmulator } from "@flamingo/emulator";
import type { GitServer } from "./servers.ts";
import type { Workspace } from "./git.ts";

/** Flamingo's Git endpoint as it is deployed: the Worker, its Durable Objects and object storage. */
export async function startFlamingoServer(workspace: Workspace): Promise<GitServer> {
  const emulator = await startEmulator({ dataDir: workspace.path("emulator"), port: 0, siteName: "git-compat" });
  const owner = emulator.asUser("owner");
  let sites = 0;

  return {
    name: "Flamingo",
    async createRepo() {
      const site = await owner.mcpCall<{ id: string }>("site_manage", {
        action: "create",
        name: `git-compat-${++sites}`,
      });
      return {
        url: `${emulator.url}/v1/orgs/${emulator.orgId}/sites/${site.id}/git`,
        headers: { Authorization: `Bearer ${owner.oauthToken}` },
      };
    },
    close: () => emulator.close(),
  };
}
