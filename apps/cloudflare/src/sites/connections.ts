import { doNames, FlamingoError, toFlamingoError, type AuthContext } from "@flamingo/protocol";
import { readBouncerSession } from "../bouncer.ts";
import { resolveAuthFromBouncerSession } from "../auth.ts";
import { checkConsumer, denied, isOAuth, personalUser, type Change, type Consumer, type Registration } from "../dos/connections.ts";
import { accountOwner } from "../dos/shared-api.ts";
import type { Env } from "../env.ts";
import { htmlPage } from "../html-page.ts";
import { escapeHtml as esc } from "./pages.ts";

function hidden(name: string, value: string) {
  return `<input type="hidden" name="${name}" value="${esc(value)}">`;
}

export function describeRequest(c: Consumer) {
  const { auth, hosts, paths, methods } = c.api;
  if (auth.type !== "connection") denied();
  return `<p>Database <code>${esc(c.db)}</code> requests <strong>${esc(c.alias)}</strong> through ${esc(auth.name)}.</p>
  <p>${esc(methods.join(", "))} on ${esc(hosts[0]!)} at these exact paths</p>
  <ul>${paths.map((p) => `<li><code>${esc(p)}</code></li>`).join("")}</ul>
  <p>${auth.tools.length ? "MCP tools limited to " + esc(auth.tools.join(", ")) : "Allows arbitrary query parameters and request bodies for these methods."}</p>
  ${auth.scopes.length ? "<p>Requested scopes</p><code>" + esc(auth.scopes.join(" ")) + "</code>" : ""}
  <p>Database owners can change their pages and rules and store returned data.</p>`;
}

async function review(env: Env, auth: AuthContext, db: string, alias: string) {
  if (!/^db_[a-zA-Z0-9_-]+$/.test(db) || !/^[a-zA-Z0-9_-]{1,64}$/.test(alias)) {
    throw new FlamingoError("INVALID_QUERY", "Enter the database ID and local API name.");
  }
  const meta = await env.ORG_DO.getByName(doNames.org(auth.orgId)).getDatabaseMeta(db);
  if (!meta) throw new FlamingoError("NOT_FOUND", "Database not found.");
  const consumer = await env.DATABASE_DO.getByName(doNames.database(auth.orgId, db)).connectionRequest(alias, auth.orgId);
  return { consumer, title: meta.name };
}

export async function handleConnectionManager(request: Request, env: Env, url: URL) {
  const match = /^\/v1\/orgs\/([^/]+)\/connections$/.exec(url.pathname);
  if (!match) return null;
  const title = "API connections";
  try {
    const orgId = decodeURIComponent(match[1]!);
    const { session } = await readBouncerSession(request, env, { refresh: false });
    if (!session) {
      const login = new URL("/auth/login", url);
      login.searchParams.set("return_to", url.pathname + url.search);
      return Response.redirect(login.href, 302);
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
          const { consumer } = await review(env, auth, value("db"), value("alias"));
          if (consumer.generation !== value("generation")) denied("The requested operations changed. Review again.");
          change = { action, consumer, automated: value("automated") === "yes" };
        } else if (action === "revoke") {
          change = { action, grant: value("grant") };
        } else if (action === "suspend" || action === "resume") {
          change = { action };
        } else denied();
        await org.changeConnection(auth, name, value("revision"), change);
      }
      return Response.redirect(new URL(url.pathname, url).href, 303);
    }
    if (request.method !== "GET") denied();
    const connections = await org.listConnections(auth);
    const post = (name: string, revision: string, action: string, label: string, fields = "") =>
      `<form method="post">${hidden("name", name)}${hidden("uid", uid)}${hidden("revision", revision)}
      ${fields}<button name="action" value="${action}">${label}</button></form>`;
    let body = `<h1>API connections</h1><p>Organization <code>${esc(orgId)}</code> · Signed in as <code>${esc(uid)}</code></p>`;
    if (url.searchParams.has("db")) {
      const { consumer, title: dbTitle } = await review(env, auth, url.searchParams.get("db")!, url.searchParams.get("alias") ?? "");
      const spec = consumer.api.auth;
      if (spec.type !== "connection") denied();
      const c = connections.find((item) => item.name === spec.name && item.manages);
      if (!c) denied("Register this connection first or ask a named maintainer.");
      checkConsumer(c.name, c.registration, consumer);
      body += `<h2>Review access for ${esc(dbTitle)}</h2>${describeRequest(consumer)}
        ${isOAuth(c.registration) ? "<p>Each viewer must also approve using their account.</p>" : "<p>Permitted viewers will spend this service credential.</p>"}
        ${post(c.name, c.revision, "grant", "Approve this database", hidden("db", consumer.db) + hidden("alias", consumer.alias) +
          hidden("generation", consumer.generation) + (isOAuth(c.registration) ? "" : '<label><input type="checkbox" name="automated" value="yes"> Also allow agents, service callers and trusted server bindings</label>'))}
        <a href="${esc(url.pathname)}">Cancel</a>`;
      return htmlPage({ title, body });
    }
    const password = '<input name="secret" type="password" required autocomplete="off" aria-label="Credential" placeholder="Secret value">';
    body += "<h2>Your accounts</h2>";
    const accounts = await member.listAccounts();
    if (!accounts.length) body += "<p>No provider accounts connected.</p>";
    for (const a of accounts) {
      body += `<p>${esc(a.app)} · ${esc(a.label)}</p>${post(a.app, "", "disconnect", "Disconnect from all databases")}`;
    }
    body += `<h2>Review a database request</h2>
      <form method="get"><input name="db" placeholder="Database ID" required><input name="alias" placeholder="Local API name" required><button>Review</button></form>`;
    for (const c of connections) {
      body += `<hr><h2>${esc(c.name)}${c.suspended ? " · Suspended" : ""}</h2>
        <p>${esc(c.registration.host)} · ${esc(c.registration.kind)} · ${esc(c.registration.field)}</p>`;
      if (!c.suspended) body += post(c.name, c.revision, "suspend", "Suspend");
      if (!c.manages) continue;
      if (c.suspended) body += post(c.name, c.revision, "resume", "Resume");
      for (const g of c.grants) {
        body += `<details><summary>${esc(g.db)} / ${esc(g.alias)}</summary><code>${esc(g.policy)}</code>
          <p>Automation ${g.automated ? "allowed" : "disabled"}</p>${post(c.name, c.revision, "revoke", "Revoke grant", hidden("grant", g.grant_key))}</details>`;
      }
      body += `<details><summary>Manage credential and maintainers</summary>
        <p>Each maintainer can rotate the secret and change grants and maintainers. Enter member IDs separated by commas.</p>
        ${post(c.name, c.revision, "maintainers", "Save maintainers", '<input name="members" required value="' + esc(c.maintainers.join(", ")) + '">')}
        ${post(c.name, c.revision, "rotate", "Rotate secret", password)}</details>`;
    }
    body += `<hr><h2>Register a connection</h2>
      <p>For service keys, enter the header or query name and its full value, including any Bearer prefix. For OAuth, enter the client ID and client secret. Register this redirect URI</p>
      <code>${esc(url.origin)}/oauth/apis/callback</code>
      <form method="post">${hidden("uid", uid)}
      <input name="name" required placeholder="Connection name">
      <input name="host" required placeholder="Exact API hostname">
      <select name="kind" aria-label="Authentication"><option value="header">Header</option><option value="query">Query</option><option value="google">Google OAuth</option><option value="github">GitHub OAuth</option></select>
      <input name="field" required placeholder="Header, query name or client ID">${password}
      <button name="action" value="create">Register</button></form>`;
    return htmlPage({ title, body });
  } catch (e) {
    const error = toFlamingoError(e);
    return htmlPage({ title, status: error.status, body: `<h1>Could not manage connection</h1><p>${esc(error.message)}</p><a href="${esc(url.pathname)}">Back to connections</a>` });
  }
}
