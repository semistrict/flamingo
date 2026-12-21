import { SELF } from "cloudflare:test";
import { expect } from "vitest";
import { doNames, EMBED_CREDENTIAL_HEADER, type AuthContext } from "@flamingo/protocol";
import { formatEmbedCredential } from "../src/embed/credential.ts";
import {
  EMBED_OPEN_PATH,
  EMBED_SIGN_IN_PATH,
  EMBED_SIGN_IN_POLL_PATH,
  type EmbedSignInPoll,
  type EmbedSignInStart,
  type OpenedEmbed,
} from "../src/embed/wire.ts";
import { env } from "./env.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";

/** An app that shows Flamingo pages. */
export const HOST = "https://acme.d7.semistrict.com";

export interface Person {
  sub: string;
  uid: string;
  orgId: string;
  headers: Record<string, string>;
}

export async function signInPerson(sub: string, bouncerOrgId: string): Promise<Person> {
  const cookie = await fakeBouncer.signIn({
    id_token: fakeBouncer.signIdToken({
      sub,
      name: sub,
      org_id: bouncerOrgId,
      org_name: "Embed Org",
      roles: ["member"],
      permissions: ["db:manage"],
    }),
  });
  const headers = { Cookie: cookie, Origin: APP_ORIGIN };
  const me = await (
    await SELF.fetch(`${APP_ORIGIN}/auth/me`, { headers })
  ).json<{ user: { id: string }; org: { orgId: string } }>();
  return { sub, uid: me.user.id, orgId: me.org.orgId, headers };
}

/** Whom Bouncer lists in the organization from now on. */
export function setMembers(bouncerOrgId: string, subs: string[]): void {
  fakeBouncer.onApi("GET", `/api/v1/orgs/${bouncerOrgId}/members`, () =>
    Response.json({
      data: subs.map((sub) => ({ id: `mem_${sub}`, user_sub: sub, status: "active", roles: [{ slug: "member" }] })),
    }),
  );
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

export async function createPanel(owner: Person, name = "Panel") {
  const res = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
    method: "POST",
    headers: { ...owner.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: string };
  const db = env.DATABASE_DO.getByName(doNames.database(owner.orgId, id));
  const auth = databaseOwner(owner.orgId, owner.uid);
  await db.createRecord(auth, "flamingo:pages", { route: "/", title: "Panel", body: "<h1>Hi</h1>" }, { id: "home" });
  return { id, db, auth, url: `${APP_ORIGIN}/sites/${owner.orgId}/${id}/?flamingo_embed=1` };
}

export async function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return SELF.fetch(`${APP_ORIGIN}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

export async function startSignIn(url: string, origin = HOST): Promise<EmbedSignInStart> {
  const res = await post(EMBED_SIGN_IN_PATH, { url, origin });
  expect(res.status).toBe(200);
  return res.json();
}

export async function pollSignIn(pollToken: string): Promise<EmbedSignInPoll> {
  const res = await post(EMBED_SIGN_IN_POLL_PATH, { pollToken });
  expect(res.status).toBe(200);
  return res.json();
}

export function answerSignIn(
  { approveUrl }: EmbedSignInStart,
  person: Person,
  decision: "allow" | "cancel",
  headers: Record<string, string> = {},
): Promise<Response> {
  return SELF.fetch(approveUrl, {
    method: "POST",
    headers: { ...person.headers, ...headers },
    body: new URLSearchParams({ decision }),
    redirect: "manual",
  });
}

/** Sign `person` in from inside `origin`; returns what the frame proves itself with. */
export async function embedCredential(url: string, person: Person, origin = HOST): Promise<string> {
  const started = await startSignIn(url, origin);
  expect((await answerSignIn(started, person, "allow")).status).toBe(200);
  const answer = await pollSignIn(started.pollToken);
  if (answer.status !== "approved") throw new Error(`not approved: ${answer.status}`);
  return formatEmbedCredential({ grant: answer.grant, origin });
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
