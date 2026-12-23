import path from "node:path";
import { createClient, type FlamingoClient } from "@flamingo/client";
import { startEmbedHost, type EmbedHost } from "./embed-host.ts";
import { FakeIssuer, type VouchedPerson } from "./fake-issuer.ts";
import { errorOf, McpClient } from "./flamingo.ts";
import { SIDE_PANEL_HTML } from "./side-panel.ts";
import { WorkerProcess } from "./worker-process.ts";

/** Makes the panels. */
export const OLIVE: VouchedPerson = { sub: "gh:1", name: "Olive", org: { id: "gh_org_1", name: "Acme", role: "admin" } };
/** In the same organization: may read them. */
export const REMY: VouchedPerson = { sub: "gh:2", name: "Remy", org: { id: "gh_org_1", name: "Acme", role: "member" } };
/** In another organization. */
export const SAM: VouchedPerson = { sub: "gh:3", name: "Sam", org: { id: "gh_org_2", name: "Elsewhere", role: "admin" } };

export interface Panel {
  orgId: string;
  databaseId: string;
  /** Its normal address. */
  url: string;
  /** The database, as Olive. */
  db: FlamingoClient;
}

/** Flamingo, and an app of another site that shows Flamingo pages and vouches for its own users. */
export interface EmbedStack {
  issuer: FakeIssuer;
  flamingo: WorkerProcess;
  host: EmbedHost;
  /** A new database, made and published to by Olive's agent, with `html` as its home page. */
  createPanel(name: string, html?: string): Promise<Panel>;
  stop(): Promise<void>;
}

export async function startEmbedStack({ dir, ports = {} }: {
  /** State and logs. */
  dir: string;
  ports?: { issuer?: number; flamingo?: number; host?: number };
}): Promise<EmbedStack> {
  const issuer = await FakeIssuer.start(ports.issuer);
  const host = await startEmbedHost(issuer, [OLIVE, REMY, SAM], ports.host);
  const flamingo = await WorkerProcess.start({
    name: "embed",
    stateDir: path.join(dir, "state"),
    logFile: path.join(dir, "worker.log"),
    env: { TRUSTED_ISSUERS: issuer.url },
    port: ports.flamingo,
  });
  /** An access token for Olive's agent: an assertion, exchanged. */
  const agentToken = async (): Promise<string> => {
    const res = await fetch(`${flamingo.url}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: issuer.assertion(OLIVE, `${flamingo.url}/oauth/token`),
      }),
    });
    if (!res.ok) throw await errorOf(res);
    return ((await res.json()) as { access_token: string }).access_token;
  };
  return {
    issuer,
    flamingo,
    host,
    async createPanel(name, html = SIDE_PANEL_HTML) {
      const mcp = new McpClient(flamingo.url, await agentToken());
      const orgId = issuer.organizationId(OLIVE.org.id);
      const { id: databaseId } = await mcp.call<{ id: string }>("site_manage", { action: "create", name });
      const db = createClient({ url: flamingo.url, orgId, siteId: databaseId, getToken: agentToken, cache: false });
      await db.collection("flamingo:pages").create({ route: "/", title: name, body: html }, { id: "home" });
      return { orgId, databaseId, url: `${flamingo.url}/sites/${orgId}/${databaseId}/`, db };
    },
    async stop() {
      await Promise.all([flamingo.stop(), issuer.stop(), host.stop()]);
    },
  };
}
