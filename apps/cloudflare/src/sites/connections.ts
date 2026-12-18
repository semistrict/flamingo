import { oauthSettings, probeProvider, resolveConnectionProbe } from "../dos/shared-api.ts";
import {
  ConnectionChangeSchema, doNames, findProviderById, FlamingoError, matchProviderByHosts, toFlamingoError,
  type AuthContext, type OrgOverview, type AuditSource, type ConnectionChange,
} from "@flamingo/protocol";
import { getAwsCallerIdentity } from "@flamingo/core";
import { readBouncerSession, deriveUserId, getBouncerIssuerUrl, listBouncerOrgMembers, type FlamingoSession } from "../bouncer.ts";
import { assertDatabaseGrant, databaseRoles, auditActorFromAuth, resolveAuthFromBouncerSession } from "../auth.ts";
import { accountUser, denied, isAwsOidc, isClientCredentials, personalUser, managementUser, registrationFrom, type Change, type Consumer } from "../dos/connections.ts";
import type { Env } from "../env.ts";
import { sealJson, unsealJson } from "../sealed.ts";
import { jsonError } from "../http.ts";
import { escapeHtml as esc } from "./pages.ts";
import { discoverOAuthIssuer } from "./oidc-discovery.ts";
import { canonicalWorkloadIssuer } from "../workload-identity.ts";

const headers = { "Cache-Control": "private, no-store", Vary: "Accept, Cookie" };

export async function memberLabel(env: Env, id: string) {
  const profile = await env.USER_DO.getByName(doNames.user(id)).getUser();
  return profile?.displayName || null;
}

async function memberOptions(env: Env, origin: string, session: Pick<FlamingoSession, "bouncerOrgId" | "bouncerSub" | "issuer" | "temporary">) {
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

async function dashboard(env: Env, origin: string, auth: AuthContext) {
  const org = env.ORG_DO.getByName(doNames.org(auth.orgId));
  const [connections, accounts, { databases }, workloadIdentityIssuer] = await Promise.all([
    org.listConnections(auth, origin),
    env.MEMBER_DO.getByName(doNames.member(auth.orgId, managementUser(auth))).listAccounts(),
    org.getOverview(auth) as Promise<OrgOverview>,
    org.getWorkloadIdentityIssuer(origin),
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
    workloadIdentityIssuer: workloadIdentityIssuer ?? "",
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
  const provider = matchProviderByHosts(hosts);
  return `<section style="border:1px solid #8885;border-radius:12px;padding:0 1rem;overflow-wrap:anywhere">
  <p><strong>${esc(auth.name)}</strong>${provider ? " · " + esc(provider.name) : ""}</p>
  <p>${esc(methods.join(", "))} on ${esc(hosts.join(", "))} at these paths</p>
  <ul>${paths.map((p) => `<li><code>${esc(p)}</code></li>`).join("")}</ul>
  ${paths.some(path => path.includes("*")) ? "<p>* matches one segment. A final /* includes the parent and all descendants.</p>" : ""}
  <p>${auth.tools.length
    ? "MCP tools limited to " + esc(auth.tools.join(", "))
    : auth.allowedOperations?.length
      ? "RPC operations limited to " + esc(auth.allowedOperations.flatMap(rule => rule.values).join(", "))
      : "Allows arbitrary query parameters and request bodies for these methods."}</p>
  ${auth.scopes.length ? "<p>Requested scopes</p><code>" + esc(auth.scopes.join(" ")) + "</code>" : ""}
  </section><p>Database owners can change their pages and rules and store returned data.</p>`;
}

async function review(env: Env, auth: AuthContext, db: string, alias: string) {
  if (!/^db_[a-zA-Z0-9_-]+$/.test(db) || !alias) {
    throw new FlamingoError("INVALID_QUERY", "Refresh Connections to review this request.");
  }
  assertDatabaseGrant(auth, db);
  const meta = await env.ORG_DO.getByName(doNames.org(auth.orgId)).getDatabaseMeta(db);
  if (!meta) throw new FlamingoError("NOT_FOUND", "Database not found.");
  return env.DATABASE_DO.getByName(doNames.database(auth.orgId, db)).connectionRequest(alias, auth.orgId);
}

type Draft = { orgId: string; uid: string; exp: number; input: ConnectionChange };

async function openDraft(env: Env, auth: AuthContext, token: string) {
  const draft = await unsealJson<Draft>(env, "connection-draft", token);
  if (!draft || draft.exp <= Date.now() || draft.orgId !== auth.orgId || draft.uid !== auth.uid) {
    denied("This setup link expired or belongs to another account. Request a new link.");
  }
  return draft.input;
}

function commandUser(env: Env, auth: AuthContext, personal = false) {
  if (auth.issuer !== getBouncerIssuerUrl(env) || auth.temporary || !auth.scopes.includes("connections:manage")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Connection management requires explicit user authorization.", {
      hint: "Sign in with flamingo login --connections or request connections:manage through OAuth.",
    });
  }
  return personal ? accountUser(auth) : managementUser(auth);
}

export async function inspectConnections(env: Env, origin: string, auth: AuthContext, section: "overview" | "members") {
  const uid = commandUser(env, auth);
  if (section === "members") {
    const options = await memberOptions(env, origin, {
      bouncerOrgId: typeof auth.claims.org_id === "string" ? auth.claims.org_id : null,
      bouncerSub: String(auth.claims.sub), issuer: auth.issuer!, temporary: false,
    });
    if (!options.some(m => m.id === uid)) options.unshift({ id: uid, label: "You" });
    return options;
  }
  const state = await dashboard(env, origin, auth);
  const requests = state.requests.map(request => {
    const current = state.connections.find(c => c.name === request.name && c.manages && !c.suspended);
    if (!current) return request;
    return { ...request, approval: {
      action: "grant", name: current.name, revision: current.revision,
      databaseId: request.db, api: request.alias, generation: request.generation,
    } satisfies ConnectionChange };
  });
  return { ...state, requests, callbackUrl: new URL("/oauth/apis/callback", origin).href, url: managerUrl(origin, auth).href };
}

export function managerUrl(origin: string, auth: AuthContext) {
  return new URL("/v1/orgs/" + encodeURIComponent(auth.orgId) + "/connections", origin);
}

export async function connectLink(env: Env, origin: string, auth: AuthContext, input: { databaseId: string; api: string }) {
  assertDatabaseGrant(auth, input.databaseId);
  const db = env.DATABASE_DO.getByName(doNames.database(auth.orgId, input.databaseId));
  const consumer = await db.viewerConnection(auth, input.api);
  if (!consumer || !await env.ORG_DO.getByName(doNames.org(auth.orgId)).canConnect(auth, consumer)) {
    denied("Choose a shared OAuth API with an active database grant.");
  }
  const url = managerUrl(origin, auth);
  url.searchParams.set("db", input.databaseId);
  url.searchParams.set("connect", input.api);
  return { url: url.href };
}

export async function manageConnection(env: Env, origin: string, auth: AuthContext, input: ConnectionChange, source: AuditSource) {
  const uid = commandUser(env, auth, input.action === "disconnect" || input.action === "disconnect_here");
  return applyChange(env, origin, auth, uid, input, source);
}

async function testConnection(env: Env, origin: string, auth: AuthContext, uid: string, name: string, revision?: string) {
  const org = env.ORG_DO.getByName(doNames.org(auth.orgId));
  const plan = await org.testConnectionCredential(auth, name, revision);
  const { registration, instance } = plan;
  const started = Date.now();
  const failed = (status: number, error: string) => ({ ok: false, status, latencyMs: Date.now() - started, error });
  if (isAwsOidc(registration)) {
    try {
      const { credentials } = await org.testConnectionAwsCredentials(auth, name, plan.revision, origin);
      const caller = await getAwsCallerIdentity({
        region: registration.region,
        credentials,
      });
      return {
        ok: true,
        status: 200,
        latencyMs: Date.now() - started,
        identity: caller.arn,
        account: caller.account,
        arn: caller.arn,
        userId: caller.userId,
      };
    } catch (err) {
      const failure = toFlamingoError(err);
      if (failure.code === "UPSTREAM_UNAVAILABLE") return failed(0, failure.message);
      if (failure.code === "UNAUTHENTICATED") return failed(401, failure.message);
      if (failure.code === "INTERNAL_ERROR") return failed(500, failure.message);
      throw err;
    }
  }
  const probe = resolveConnectionProbe(registration);
  let credential = plan.secret;
  let identity: string | undefined;
  if (isClientCredentials(registration)) {
    try {
      credential = (await org.testConnectionClientToken(auth, name, plan.revision)).accessToken;
    } catch (err) {
      const failure = toFlamingoError(err);
      if (failure.code === "UPSTREAM_UNAVAILABLE") return failed(0, "The OAuth token endpoint could not be reached.");
      if (failure.code === "UNAUTHENTICATED") return failed(401, failure.message);
      throw err;
    }
    if (!probe) {
      return {
        ok: true, status: 200, latencyMs: Date.now() - started,
        message: "OAuth 2.0 client_credentials token obtained.",
      };
    }
  } else if (registration.kind === "oauth2") {
    const settings = oauthSettings(registration);
    const member = env.MEMBER_DO.getByName(doNames.member(auth.orgId, uid));
    const account = { app: name, instance, probe: true, grant: "", scopes: [] };
    identity = (await member.accountStatus(account)).label;
    if (!identity) return {
      ok: true, status: 200, needsUserSignIn: true,
      message: "OAuth app saved — connect an account from any granted site to test live calls.",
    };
    const client = { ...settings, apiId: name, principal: uid, binding: plan.revision, clientSecret: plan.secret };
    try {
      credential = await member.accountAccess(account, client);
    } catch (err) {
      const failure = toFlamingoError(err);
      if (failure.code === "UPSTREAM_UNAVAILABLE") return failed(0, "The provider could not be reached.");
      if (failure.code === "UNAUTHENTICATED" || failure.code === "API_NOT_CONNECTED") {
        return failed(401, "Reconnect your account from a granted site.");
      }
      throw err;
    }
  }
  const hosts = registration.hosts ?? [registration.host];
  if (!probe || (registration.kind !== "oauth2" && !hosts.includes(new URL(probe.url).hostname))) {
    return failed(400, "No safe test endpoint is available for this connection.");
  }
  let result = await probeProvider(probe, registration, credential).catch(() => null);
  if (result?.status === 401 && isClientCredentials(registration)) {
    try {
      credential = (await org.testConnectionClientToken(auth, name, plan.revision, true)).accessToken;
      result = await probeProvider(probe, registration, credential).catch(() => null);
    } catch (err) {
      const failure = toFlamingoError(err);
      if (failure.code === "UPSTREAM_UNAVAILABLE") return failed(0, "The OAuth token endpoint could not be reached.");
      if (failure.code === "UNAUTHENTICATED") return failed(401, failure.message);
      throw err;
    }
  }
  if (!result) return failed(0, "The provider could not be reached.");
  if (!result.ok) return failed(result.status, "The provider rejected the test request.");
  return { ok: true, status: result.status, latencyMs: Date.now() - started, ...(identity && { identity }) };
}

async function applyChange(env: Env, origin: string, auth: AuthContext, uid: string, input: ConnectionChange, source: AuditSource) {
  const { action, revision, secret } = input;
  if (action !== "disconnect" && action !== "disconnect_here") managementUser(auth);
  if (action === "discover") return discoverOAuthIssuer(input.issuer!);
  const name = input.name!;
  if (action === "test") return testConnection(env, origin, auth, uid, name, revision);
  const org = env.ORG_DO.getByName(doNames.org(auth.orgId));
  const member = env.MEMBER_DO.getByName(doNames.member(auth.orgId, uid));
  const isKeylessCreate = action === "create" && input.registration?.kind === "aws_oidc";
  if ((action === "create" && !isKeylessCreate) || action === "rotate") {
    if (!secret) {
      if (action === "rotate") {
        const existing = (await org.listConnections(auth, origin)).find(c => c.name === name && c.manages && c.revision === revision);
        if (!existing) denied("Inspect this connection before replacing its secret.");
        if (isAwsOidc(existing.registration)) {
          throw new FlamingoError("INVALID_QUERY", "Keyless AWS OIDC connections do not have a static secret to rotate.");
        }
      }
      const exp = Date.now() + 15 * 60_000;
      const url = managerUrl(origin, auth);
      url.searchParams.set("draft", await sealJson(env, "connection-draft", { exp, uid, orgId: auth.orgId, input } satisfies Draft));
      return { action, name, status: "awaiting_secret", url: url.href, expiresAt: new Date(exp).toISOString() };
    }
  }
  if (action === "disconnect" || action === "disconnect_here") {
    let grant: string | undefined;
    if (action === "disconnect_here") {
      await databaseRoles(env, auth, input.databaseId!);
      grant = await org.accountGrant(auth, name, input.databaseId!, input.api!);
    }
    await member.disconnectAccount(name, grant);
    return { action, name, status: "disconnected" };
  }
  let change: Change;
  switch (action) {
    case "create": change = { action, registration: input.registration!, ...(secret ? { secret } : {}) }; break;
    case "rotate": change = { action, secret: secret! }; break;
    case "maintainers": change = { action, members: [...new Set(input.members!)] }; break;
    case "grant": {
      const consumer = await review(env, auth, input.databaseId!, input.api!);
      if (consumer.generation !== input.generation) denied("The request changed. Inspect the connection again.");
      change = { action, consumer, automated: input.automated ?? false };
      break;
    }
    case "revoke": change = { action, grant: input.grant! }; break;
    case "delete": case "resume": case "suspend": change = { action }; break;
  }
  await org.changeConnection(auth, name, revision ?? "", change, auditActorFromAuth(auth, source));
  if (isKeylessCreate) {
    const created = (await org.listConnections(auth, origin)).find(c => c.name === name);
    return { action, name, status: "applied", ...(created?.awsOidc ? { awsOidc: created.awsOidc } : {}) };
  }
  return { action, name, status: "applied" };
}

function formSecret(form: FormData, value: (name: string) => string): string {
  const direct = value("secret");
  if (direct) return direct;
  if (form.has("basicUsername") || form.has("basicPassword")) {
    return JSON.stringify({
      username: String(form.get("basicUsername") ?? ""),
      password: String(form.get("basicPassword") ?? ""),
    });
  }
  const headerNames = form.getAll("headerName").map(v => String(v).trim());
  const headerValues = form.getAll("headerValue").map(v => String(v));
  if (headerNames.length > 0 && headerNames.length === headerValues.length) {
    const entries: Record<string, string> = {};
    for (let i = 0; i < headerNames.length; i++) {
      if (headerNames[i]) entries[headerNames[i]!] = headerValues[i]!;
    }
    if (Object.keys(entries).length > 0) return JSON.stringify(entries);
  }
  return "";
}

function formChange(form: FormData, uid: string) {
  const value = (name: string) => String(form.get(name) ?? "").trim();
  if (value("uid") !== uid) denied("Reload this page with your current account.");
  const action = value("action");
  if (action === "discover") {
    const parsed = ConnectionChangeSchema.safeParse({ action: "discover", issuer: value("issuer") });
    if (!parsed.success) throw new FlamingoError("INVALID_QUERY", parsed.error.issues[0]!.message);
    return parsed.data;
  }
  const input: Record<string, unknown> = { action, name: value("name") };
  if (value("revision")) input.revision = value("revision");
  if (action === "rotate") input.secret = formSecret(form, value);
  if (action === "create") {
    // Older forms used the OAuth preset itself as the credential kind.
    const legacy = findProviderById(value("kind"));
    const preset = value("preset") || (legacy && value("kind"));
    const provider = preset ? findProviderById(preset) : undefined;
    const mode = (!legacy && value("kind")) || value("authMode") || (provider?.awsOidc ? "aws_oidc" : provider?.oauth ? "oauth2" : "header");
    const kind = mode === "service" ? "header" : mode === "oauth" ? "oauth2" : mode;
    if (kind !== "aws_oidc") input.secret = formSecret(form, value);
    const service = kind === "header" ? provider?.service : undefined;
    const hosts = [...form.getAll("host"), ...form.getAll("hosts")]
      .flatMap(item => String(item).split(/[\s,]+/)).filter(Boolean);
    const defaultHeadersRaw = value("defaultHeaders");
    let defaultHeaders: Record<string, string> | undefined;
    if (defaultHeadersRaw) {
      try {
        defaultHeaders = JSON.parse(defaultHeadersRaw) as Record<string, string>;
      } catch {
        throw new FlamingoError("INVALID_QUERY", "Invalid defaultHeaders JSON.");
      }
    }
    const probePath = value("probePath") || undefined;
    const baseReg: Record<string, unknown> = {
      ...(kind === "aws_oidc"
        ? (hosts.length ? { hosts } : {})
        : { hosts: hosts.length ? hosts : provider?.hosts }),
      kind,
      ...(preset && { preset }),
      ...(defaultHeaders && { defaultHeaders }),
      ...(kind !== "aws_oidc" && probePath && { probePath }),
    };
    if (kind === "aws_oidc") {
      const services = form.getAll("services").flatMap(v => String(v).split(/[\s,]+/)).filter(Boolean);
      const durationRaw = value("durationSeconds");
      const audience = value("audience");
      Object.assign(baseReg, {
        roleArn: value("roleArn"),
        region: value("region"),
        services,
        ...(durationRaw ? { durationSeconds: Number(durationRaw) } : {}),
        ...(audience ? { audience } : {}),
      });
    } else if (kind === "oauth2") {
      Object.assign(baseReg, {
        clientId: value("clientId") || value("field"),
        ...Object.fromEntries(
          ["grantType", "authorizeUrl", "tokenUrl", "refreshUrl", "userInfoUrl", "issuer", "tokenAuthMethod", "tokenBodyFormat", "scopeSeparator", "subjectField", "labelField"]
            .filter(key => value(key))
            .map(key => [key, value(key)]),
        ),
      });
      const pkceRaw = value("pkce");
      if (pkceRaw === "true" || pkceRaw === "false") baseReg.pkce = pkceRaw === "true";
      const defaultScopesRaw = value("defaultScopes");
      if (defaultScopesRaw) {
        baseReg.defaultScopes = defaultScopesRaw.split(/[\s,]+/).filter(Boolean);
      }
    } else if (kind === "headers") {
      const fields = form.getAll("headerName").map(v => String(v).trim()).filter(Boolean);
      const explicitFields = form.getAll("fields").flatMap(v => String(v).split(/[\s,]+/)).filter(Boolean);
      baseReg.fields = fields.length ? fields : explicitFields;
    } else if (kind === "header" || kind === "query") {
      Object.assign(baseReg, {
        field: value("field") || service?.field,
        valuePrefix: form.has("valuePrefix") ? String(form.get("valuePrefix")) : service?.valuePrefix,
      });
    }
    input.registration = registrationFrom(baseReg);
  }
  if (action === "maintainers") input.members = value("members").split(/[\s,]+/).filter(Boolean);
  if (action === "grant") Object.assign(input, {
    databaseId: value("db"), api: value("alias"), generation: value("generation"), automated: value("automated") === "yes",
  });
  if (action === "revoke") input.grant = value("grant");
  const parsed = ConnectionChangeSchema.safeParse(input);
  if (!parsed.success) throw new FlamingoError("INVALID_QUERY", parsed.error.issues[0]!.message);
  return parsed.data;
}

export async function handleConnectionManager(request: Request, env: Env, url: URL) {
  const match = /^\/v1\/orgs\/([^/]+)\/connections$/.exec(url.pathname);
  if (!match) return null;
  const json = request.headers.get("Accept")?.includes("application/json");
  const settings = new URL("/settings/connections", url);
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
      if (session.orgId !== orgId) settings.pathname = "/settings/general";
      else if (url.searchParams.has("draft")) {
        settings.hash = "draft=" + encodeURIComponent(url.searchParams.get("draft")!);
      } else if (url.searchParams.has("connect")) {
        const db = url.searchParams.get("db") ?? "";
        const api = url.searchParams.get("connect")!;
        if (!/^db_[a-zA-Z0-9_-]+$/.test(db) || !/^[a-zA-Z0-9_-]{1,64}$/.test(api)) denied();
        const viewer = await resolveAuthFromBouncerSession(env, session, { orgId, databaseId: db });
        const target = env.DATABASE_DO.getByName(doNames.database(orgId, db));
        if (!await target.viewerConnection(viewer, api)) denied();
        return Response.redirect(new URL("/v1/orgs/" + encodeURIComponent(orgId) + "/dbs/" + db + "/apis/" + api + "/connect", url).href, 302);
      }
      return new Response(null, { status: 302, headers: { ...headers, Location: settings.href } });
    }
    const auth = await resolveAuthFromBouncerSession(env, session, { orgId });
    const uid = personalUser(auth);
    if (request.method === "POST") {
      if (request.headers.get("Origin") !== url.origin) denied("Use the Flamingo connection manager.");
      const input = formChange(await request.formData(), uid);
      const result = await applyChange(env, url.origin, auth, uid, input, "console");
      if (input.action === "test" || input.action === "discover") return Response.json(result, { headers });
      return json ? Response.json({ ok: true }, { headers }) : Response.redirect(settings.href, 303);
    }
    if (request.method !== "GET") denied();
    if (auth.isGuest && !url.searchParams.has("draft") && !url.searchParams.has("members")) {
      const [accounts, workloadIdentityIssuer] = await Promise.all([
        env.MEMBER_DO.getByName(doNames.member(orgId, uid)).listAccounts(),
        env.ORG_DO.getByName(doNames.org(orgId))
          .getWorkloadIdentityIssuer(url.origin)
          .catch(() => canonicalWorkloadIssuer(env, url.origin)),
      ]);
      return Response.json({
        accounts, connections: [], requests: [], members: [], incomplete: false,
        workloadIdentityIssuer: workloadIdentityIssuer ?? "",
      }, { headers });
    }
    managementUser(auth);
    if (url.searchParams.has("draft")) {
      return Response.json(await openDraft(env, auth, url.searchParams.get("draft")!), { headers });
    }
    if (url.searchParams.has("members")) {
      return Response.json(await memberOptions(env, url.origin, session), { headers });
    }
    return Response.json(await dashboard(env, url.origin, auth), { headers });
  } catch (e) {
    return jsonError(e, headers);
  }
}
