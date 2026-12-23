import { SELF } from "cloudflare:test";
import { expect } from "vitest";
import { doNames, EMBED_CREDENTIAL_HEADER, type AuthContext } from "@flamingo/protocol";
import { formatEmbedCredential } from "../src/embed/credential.ts";
import { EMBED_GRANT_PATH, EMBED_OPEN_PATH, type EmbedGranted, type OpenedEmbed } from "../src/embed/wire.ts";
import { env } from "./env.ts";
import { APP_ORIGIN } from "./fake-bouncer.ts";
import { agentToken, callTool, EMBED_AUDIENCE, fakeIssuer, idsOf, type Vouched } from "./fake-issuer.ts";
import { deployTestSiteDo } from "./git-site-helper.ts";

/** An app that shows Flamingo pages. */
export const HOST = "https://acme.d7.semistrict.com";

export interface Person {
  who: Vouched;
  uid: string;
  orgId: string;
}

export async function person(sub: string, orgId: string, role: "admin" | "member" = "member"): Promise<Person> {
  const who: Vouched = { sub, name: sub, org: { id: orgId, name: "Embed Org", role } };
  return { who, ...(await idsOf(who)) };
}

export function databaseOwner(orgId: string, uid: string): AuthContext {
  return {
    orgId,
    uid,
    principalType: "user",
    issuer: null,
    member: { id: `mem_${orgId}:${uid}`, roles: ["member"], dbGrants: ["*"] },
    dbRoles: ["owner"],
    agent: null,
    session: null,
    claims: {},
    scopes: ["*"],
  };
}

/** A database `owner`'s agent made, with a page. */
export async function createPanel(owner: Person, name = "Panel") {
  const token = await agentToken(owner.who);
  const { id } = await callTool<{ id: string }>(token, "database_manage", { action: "create", name });
  const db = env.DATABASE_DO.getByName(doNames.database(owner.orgId, id));
  const auth = databaseOwner(owner.orgId, owner.uid);
  await deployTestSiteDo(
    db,
    auth,
    { "index.html": "<!doctype html><html><head><title>Panel</title></head><body><h1>Hi</h1></body></html>" },
    { manifest: { spa: false } },
  );
  return { id, db, auth, token, url: `${APP_ORIGIN}/sites/${owner.orgId}/${id}/?flamingo_embed=1` };
}

export async function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return SELF.fetch(`${APP_ORIGIN}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** Ask for a grant as the frame does; `organization` is the page's, the viewer's own by default. */
export async function requestGrant(
  { who, orgId }: Person,
  { origin = HOST, organization = orgId, audience = EMBED_AUDIENCE }: { origin?: unknown; organization?: unknown; audience?: string } = {},
): Promise<Response> {
  return post(EMBED_GRANT_PATH, { organization, origin, assertion: await fakeIssuer.assertion(who, audience) });
}

/** What a frame in the app at `origin` proves itself with, once the app has vouched for `viewer`. */
export async function embedCredential(viewer: Person, origin = HOST): Promise<string> {
  const res = await requestGrant(viewer, { origin });
  expect(res.status).toBe(200);
  const { grant, uid } = (await res.json()) as EmbedGranted;
  expect(uid).toBe(viewer.uid);
  return formatEmbedCredential({ grant, origin });
}

export async function openEmbed(
  url: string,
  credential: string | null,
  headers: Record<string, string> = {},
): Promise<{ status: number; code?: string; opened?: OpenedEmbed }> {
  const res = await post(EMBED_OPEN_PATH, { url }, { ...headers, ...(credential ? { [EMBED_CREDENTIAL_HEADER]: credential } : {}) });
  const body = (await res.json()) as OpenedEmbed & { error?: { code: string } };
  return res.ok ? { status: res.status, opened: body } : { status: res.status, code: body.error?.code };
}
