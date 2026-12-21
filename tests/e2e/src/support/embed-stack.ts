import path from "node:path";
import { createClient, type FlamingoClient } from "@flamingo/client";
import { startEmbedHost, type EmbedHost } from "./embed-host.ts";
import { FakeBouncer, type FakePerson } from "./fake-bouncer.ts";
import { errorOf } from "./flamingo.ts";
import { SIDE_PANEL_HTML } from "./side-panel.ts";
import { WorkerProcess } from "./worker-process.ts";

const ACME = { id: "org_acme", name: "Acme" };
/** Owns the panels. */
export const OLIVE: FakePerson = { sub: "sub_olive", name: "Olive", org: ACME };
/** In the same organization: may read them. */
export const REMY: FakePerson = { sub: "sub_remy", name: "Remy", org: ACME };
/** In another organization. */
export const SAM: FakePerson = { sub: "sub_sam", name: "Sam", org: { id: "org_other", name: "Elsewhere" } };

export interface Panel {
  orgId: string;
  databaseId: string;
  /** Its normal address. */
  url: string;
  /** The database, as Olive. */
  db: FlamingoClient;
}

/** Flamingo, somebody to sign in with, and an app of another site that shows Flamingo pages. */
export interface EmbedStack {
  bouncer: FakeBouncer;
  flamingo: WorkerProcess;
  host: EmbedHost;
  /** A new database of Olive's, with `html` as its home page. */
  createPanel(name: string, html?: string): Promise<Panel>;
  stop(): Promise<void>;
}

export async function startEmbedStack({ dir, ports = {} }: {
  /** State and logs. */
  dir: string;
  ports?: { bouncer?: number; flamingo?: number; host?: number };
}): Promise<EmbedStack> {
  const [bouncer, host] = await Promise.all([
    FakeBouncer.start([OLIVE, REMY, SAM], ports.bouncer),
    startEmbedHost(ports.host),
  ]);
  const flamingo = await WorkerProcess.start({
    name: "embed",
    stateDir: path.join(dir, "state"),
    logFile: path.join(dir, "worker.log"),
    env: { BOUNCER_ISSUER: bouncer.url },
    port: ports.flamingo,
  });
  const olive = await signInWithoutBrowser(flamingo.url, OLIVE);
  return {
    bouncer,
    flamingo,
    host,
    async createPanel(name, html = SIDE_PANEL_HTML) {
      const { id: databaseId } = await olive.post<{ id: string }>("/api/console/databases", { name });
      const db = createClient({ url: flamingo.url, orgId: olive.orgId, databaseId, getToken: () => olive.apiKey, cache: false });
      await db.collection("flamingo:pages").create({ route: "/", title: name, body: html }, { id: "home" });
      return { orgId: olive.orgId, databaseId, url: `${flamingo.url}/sites/${olive.orgId}/${databaseId}/`, db };
    },
    async stop() {
      await Promise.all([flamingo.stop(), bouncer.stop(), host.stop()]);
    },
  };
}

/** Sign `person` in through Flamingo's own sign-in, following its redirects by hand. */
async function signInWithoutBrowser(baseUrl: string, person: FakePerson) {
  const login = await fetch(`${baseUrl}/auth/login`, { redirect: "manual" });
  const chooser = await (await fetch(login.headers.get("Location")!)).text();
  const link = new RegExp(`href="([^"]+)">Continue as ${person.name}<`).exec(chooser);
  if (!link) throw new Error(`Bouncer's stand-in does not know ${person.name}: ${chooser}`);
  const callback = await fetch(link[1]!.replaceAll("&amp;", "&"), { redirect: "manual", headers: { Cookie: cookiesOf(login) } });
  const headers = { Cookie: cookiesOf(callback), Origin: baseUrl };
  const post = async <T>(pathname: string, body: unknown): Promise<T> => {
    const res = await fetch(baseUrl + pathname, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await errorOf(res);
    return (await res.json()) as T;
  };
  const me = await fetch(`${baseUrl}/auth/me`, { headers });
  if (!me.ok) throw await errorOf(me);
  const { org } = (await me.json()) as { org: { orgId: string } };
  const { apiKey } = await post<{ apiKey: string }>("/api/console/api-keys", {});
  return { orgId: org.orgId, apiKey, post };
}

function cookiesOf(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0]!)
    .filter((pair) => !pair.endsWith("="))
    .join("; ");
}
