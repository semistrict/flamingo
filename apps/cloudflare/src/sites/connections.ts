import { doNames, FlamingoError, type AuthContext, type OrgOverview } from "@flamingo/protocol";
import { readBouncerSession, deriveUserId, listBouncerOrgMembers, type FlamingoSession } from "../bouncer.ts";
import { resolveAuthFromBouncerSession } from "../auth.ts";
import { denied, personalUser, type Change, type Consumer, type Registration } from "../dos/connections.ts";
import { accountOwner } from "../dos/shared-api.ts";
import type { Env } from "../env.ts";
import { jsonError } from "../http.ts";
import { escapeHtml as esc } from "./pages.ts";

const headers = { "Cache-Control": "private, no-store", Vary: "Accept, Cookie" };

export async function memberLabel(env: Env, id: string) {
  const profile = await env.USER_DO.getByName(doNames.user(id)).getUser();
  return profile?.displayName || null;
}

async function memberOptions(env: Env, origin: string, session: FlamingoSession) {
  const { members, error } = await listBouncerOrgMembers(env, origin, session);
  if (error) denied("Unable to load members. Check your organization permissions and try again.");
  const options = await Promise.all(members.map(async (m) => {
    if (!m.user_sub || m.status !== "active") return null;
    const id = await deriveUserId(session.issuer, m.user_sub);
    const label = await memberLabel(env, id);
    return label ? { id, label } : null;
  }));
  return options.filter((option) => option !== null);
}

async function dashboard(env: Env, auth: AuthContext) {
  const org = env.ORG_DO.getByName(doNames.org(auth.orgId));
  const [connections, accounts, { databases }] = await Promise.all([
    org.listConnections(auth), accountOwner(env, auth).listAccounts(), org.getOverview() as Promise<OrgOverview>,
  ]);
  const maintained = connections.filter(c => c.manages).map(c => c.name);
  const allowed = auth.member!.dbGrants;
  const visible = databases.filter(db => allowed.includes("*") || allowed.includes(db.id));
  const consumers: Consumer[] = [];
  let incomplete = false;
  // Read live declarations so copies, deletions and edits need no second catalog.
  for (let i = 0; i < visible.length; i += 8) {
    const results = await Promise.allSettled(visible.slice(i, i + 8).map(db =>
      env.DATABASE_DO.getByName(doNames.database(auth.orgId, db.id)).connectionRequests(auth, maintained),
    ));
    for (const result of results) {
      if (result.status === "fulfilled") consumers.push(...result.value);
      else incomplete = true;
    }
  }
  const pending = await org.pendingConnections(auth, consumers);
  const ids = new Set(connections.flatMap(c => c.maintainers));
  const members = await Promise.all([...ids].map(async id => ({
    id, label: id === auth.uid ? "You" : (await memberLabel(env, id)) ?? "Organization member",
  })));
  const database = (id: string) => {
    const db = visible.find(d => d.id === id);
    return { title: db?.name ?? "Unavailable database", hasSite: !!db?.hasSite };
  };
  return {
    accounts, incomplete, members,
    requests: pending.map(r => ({ ...r, ...database(r.db) })),
    connections: connections.map(c => ({
      ...c, grants: c.grants.map(({ policy, ...g }) => ({
        ...g, ...database(g.db), api: JSON.parse(policy) as Consumer["api"],
        current: consumers.some(r => r.db === g.db && r.alias === g.alias && r.generation === g.generation),
      })),
    })),
  };
}

export type ConnectionsDashboard = Awaited<ReturnType<typeof dashboard>>;

export function describeRequest(c: Consumer) {
  const { auth, hosts, paths, methods } = c.api;
  if (auth.type !== "connection") denied();
  return `<section style="border:1px solid #8885;border-radius:12px;padding:0 1rem;overflow-wrap:anywhere">
  <p><strong>${esc(auth.name)}</strong></p>
  <p>${esc(methods.join(", "))} on ${esc(hosts[0]!)} at these exact paths</p>
  <ul>${paths.map((p) => `<li><code>${esc(p)}</code></li>`).join("")}</ul>
  <p>${auth.tools.length ? "MCP tools limited to " + esc(auth.tools.join(", ")) : "Allows arbitrary query parameters and request bodies for these methods."}</p>
  ${auth.scopes.length ? "<p>Requested scopes</p><code>" + esc(auth.scopes.join(" ")) + "</code>" : ""}
  </section><p>Database owners can change their pages and rules and store returned data.</p>`;
}

async function review(env: Env, auth: AuthContext, db: string, alias: string) {
  if (!/^db_[a-zA-Z0-9_-]+$/.test(db) || !alias) {
    throw new FlamingoError("INVALID_QUERY", "Refresh Connections to review this request.");
  }
  const meta = await env.ORG_DO.getByName(doNames.org(auth.orgId)).getDatabaseMeta(db);
  if (!meta) throw new FlamingoError("NOT_FOUND", "Database not found.");
  return env.DATABASE_DO.getByName(doNames.database(auth.orgId, db)).connectionRequest(alias, auth.orgId);
}

export async function handleConnectionManager(request: Request, env: Env, url: URL) {
  const match = /^\/v1\/orgs\/([^/]+)\/connections$/.exec(url.pathname);
  if (!match) return null;
  const json = request.headers.get("Accept")?.includes("application/json");
  const settings = new URL("/settings?tab=connections", url);
  try {
    const orgId = decodeURIComponent(match[1]!);
    const { session, sessionMismatch } = await readBouncerSession(request, env, {
      refresh: false, expectSessionId: request.headers.get("X-Flamingo-Session-Id")?.trim() || undefined,
    });
    if (sessionMismatch) denied("Your session changed. Refresh Settings to continue.");
    if (!session) {
      if (json) throw new FlamingoError("UNAUTHENTICATED", "Sign in again to manage connections.");
      const login = new URL("/auth/login", url);
      login.searchParams.set("return_to", url.pathname + url.search);
      return Response.redirect(login.href, 302);
    }
    if (!json && request.method === "GET") {
      if (session.orgId !== orgId) settings.searchParams.set("tab", "organization");
      return new Response(null, { status: 302, headers: { ...headers, Location: settings.href } });
    }
    const auth = await resolveAuthFromBouncerSession(env, session, { orgId });
    const uid = personalUser(auth);
    const org = env.ORG_DO.getByName(doNames.org(orgId));
    const member = accountOwner(env, auth);
    if (request.method === "POST") {
      if (request.headers.get("Origin") !== url.origin) denied("Use the Flamingo connection manager.");
      const form = await request.formData();
      const value = (name: string) => String(form.get(name) ?? "").trim();
      if (value("uid") !== uid) denied("Reload this page with your current account.");
      const name = value("name");
      const action = value("action");
      if (action === "disconnect") {
        await member.disconnectAccount(name);
      } else {
        let change: Change;
        if (action === "create" || action === "rotate") {
          const secret = value("secret");
          if (!secret || secret.length > 8192 || /[\r\n]/.test(secret)) throw new FlamingoError("INVALID_QUERY", "Enter a single credential value.");
          change = action === "rotate" ? { action, secret } : { action, secret, registration: {
            host: value("host"), kind: value("kind") as Registration["kind"], field: value("field"),
          } };
        } else if (action === "maintainers") {
          change = { action, members: [...new Set(value("members").split(/[\s,]+/).filter(Boolean))] };
        } else if (action === "grant") {
          const consumer = await review(env, auth, value("db"), value("alias"));
          if (consumer.generation !== value("generation")) denied("The requested operations changed. Review again.");
          change = { action, consumer, automated: value("automated") === "yes" };
        } else if (action === "revoke") {
          change = { action, grant: value("grant") };
        } else if (action === "suspend" || action === "resume") {
          change = { action };
        } else denied();
        await org.changeConnection(auth, name, value("revision"), change);
      }
      return json ? Response.json({ ok: true }, { headers }) : Response.redirect(settings.href, 303);
    }
    if (request.method !== "GET") denied();
    if (url.searchParams.has("members")) {
      return Response.json(await memberOptions(env, url.origin, session), { headers });
    }
    return Response.json(await dashboard(env, auth), { headers });
  } catch (e) {
    return jsonError(e, headers);
  }
}
