import type { ConnectionsDashboard } from "../src/sites/connections.ts";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { doNames, type AuthContext } from "@flamingo/protocol";
import { parseAwsAccessKey } from "../src/dos/connections/aws-access-key.ts";
import { env } from "./env.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";
import { deployTestConfigDo } from "./git-site-helper.ts";

// AWS's own examples of a key.
const KEY = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
const NEXT_KEY = { accessKeyId: "AKIAI44QH8DHBEXAMPLE", secretAccessKey: "je7MtGbClwBF/2Zp9Utk/h3yCo8nvbEXAMPLEKEY" };

const callerIdentity = `<GetCallerIdentityResponse><GetCallerIdentityResult>
  <UserId>AIDAEXAMPLE</UserId><Account>123456789012</Account><Arn>arn:aws:iam::123456789012:user/flamingo</Arn>
</GetCallerIdentityResult></GetCallerIdentityResponse>`;

interface AwsCall {
  host: string;
  authorization: string | null;
  securityToken: string | null;
}

/** Stands in for AWS, one that says the key in a header. */
function installAws(): AwsCall[] {
  const calls: AwsCall[] = [];
  const fallback = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const { hostname: host } = new URL(request.url);
    if (!host.endsWith(".amazonaws.com")) return fallback(input, init);
    calls.push({
      host,
      authorization: request.headers.get("Authorization"),
      securityToken: request.headers.get("X-Amz-Security-Token"),
    });
    if (host.startsWith("sts.")) return new Response(callerIdentity, { headers: { "Content-Type": "text/xml" } });
    return Response.json({ ok: true }, { headers: { "x-amzn-requestid": KEY.secretAccessKey } });
  }) as typeof fetch;
  return calls;
}

async function signInOwner() {
  const roles = ["admin"];
  const id_token = fakeBouncer.signIdToken({
    sub: "aws-key-owner", name: "aws-key-owner", org_id: "org_aws_access_key", org_name: "Keys", roles, permissions: ["site:manage"],
  });
  const headers = { Cookie: await fakeBouncer.signIn({ id_token }), Origin: APP_ORIGIN, "X-Flamingo-Site": "1" };
  const me = await (await SELF.fetch(`${APP_ORIGIN}/auth/me`, { headers })).json<{ user: { id: string }; org: { orgId: string } }>();
  const { user: { id: uid }, org: { orgId } } = me;
  const auth: AuthContext = {
    uid, orgId, member: { id: `mem_${orgId}:${uid}`, roles, siteGrants: ["*"] },
    siteRoles: [], principalType: "user", claims: {}, session: null, agent: null, scopes: ["*"], issuer: null,
  };
  const base = `${APP_ORIGIN}/v1/orgs/${orgId}`;
  const accept = { ...headers, Accept: "application/json" };
  const manage = async (fields: Record<string, string>) => {
    const res = await SELF.fetch(`${base}/connections`, { method: "POST", headers: accept, body: new URLSearchParams({ uid, ...fields }) });
    return { status: res.status, body: await res.json<Record<string, unknown>>() };
  };
  const listed = async () => (await SELF.fetch(`${base}/connections`, { headers: accept })).text();
  const { id } = await env.ORG_DO.getByName(doNames.org(orgId)).createDatabase({ name: "Keys", ownerId: uid });
  const site = env.DATABASE_DO.getByName(doNames.site(orgId, id));
  return { headers, auth, manage, listed, site, apis: `${base}/sites/${id}/apis` };
}

describe("AWS access keys", () => {
  it("reads both forms of the secret, and refuses keys that cannot last", () => {
    expect(parseAwsAccessKey(`${KEY.accessKeyId}:${KEY.secretAccessKey}`)).toEqual(KEY);
    expect(parseAwsAccessKey(JSON.stringify(KEY))).toEqual(KEY);
    for (const [secret, message] of [
      [`ASIAIOSFODNN7EXAMPLE:${KEY.secretAccessKey}`, /Temporary AWS access keys/],
      [KEY.accessKeyId, /secret access key that belongs/],
      [`${KEY.secretAccessKey}:${KEY.accessKeyId}`, /valid AWS access key ID/],
      [JSON.stringify({ accessKeyId: KEY.accessKeyId }), /secret access key that belongs/],
      ["{", /malformed JSON/],
    ] as const) {
      expect(() => parseAwsAccessKey(secret), secret).toThrow(message);
    }
  });

  it("signs approved requests with the stored key, tests it, replaces it, and never gives it back", async () => {
    fakeBouncer.reset();
    const restore = fakeBouncer.install();
    try {
      const { headers, auth, manage, listed, site, apis } = await signInOwner();
      const registration = { name: "aws", kind: "aws_access_key", preset: "aws", region: "us-east-1" };

      expect(await manage({ action: "create", ...registration, awsAccessKeyId: "ASIAIOSFODNN7EXAMPLE", awsSecretAccessKey: KEY.secretAccessKey }))
        .toMatchObject({ status: 400 });
      expect(await manage({ action: "create", ...registration, awsAccessKeyId: KEY.accessKeyId, awsSecretAccessKey: KEY.secretAccessKey }))
        .toEqual({ status: 200, body: { ok: true } });

      await deployTestConfigDo(site, auth, {
        apis: {
          aws: {
            hosts: ["s3.us-east-1.amazonaws.com"], paths: ["/"], methods: ["GET"],
            auth: { type: "connection", name: "aws" },
          },
        },
      });
      const approved = await SELF.fetch(`${apis}/aws/approve`, {
        method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ automation: true }),
      });
      expect(approved.status, await approved.text()).toBe(200);

      const calls = installAws();
      const signedWith = (key: string, service: string) => ({
        authorization: expect.stringMatching(new RegExp(`^AWS4-HMAC-SHA256 Credential=${key}/\\d{8}/us-east-1/${service}/aws4_request, `)),
        securityToken: null,
      });
      expect((await manage({ action: "test", name: "aws" })).body)
        .toMatchObject({ ok: true, account: "123456789012", identity: "arn:aws:iam::123456789012:user/flamingo" });
      const fetchFromS3 = () => SELF.fetch(`${apis}/proxy/s3.us-east-1.amazonaws.com/reports.json`, { headers });
      const answer = await fetchFromS3();
      expect(answer.status).toBe(200);
      expect([...answer.headers.values()].join("\n")).not.toContain(KEY.secretAccessKey);
      expect(calls).toMatchObject([signedWith(KEY.accessKeyId, "sts"), signedWith(KEY.accessKeyId, "s3")]);

      const before = await listed();
      for (const part of Object.values(KEY)) expect(before).not.toContain(part);
      const { revision } = (JSON.parse(before) as ConnectionsDashboard).connections.find(({ name }) => name === "aws")!;
      expect(await manage({
        action: "rotate", name: "aws", revision,
        awsAccessKeyId: NEXT_KEY.accessKeyId, awsSecretAccessKey: NEXT_KEY.secretAccessKey,
      })).toEqual({ status: 200, body: { ok: true } });
      expect((await fetchFromS3()).status).toBe(200);
      expect(calls.at(-1)).toMatchObject(signedWith(NEXT_KEY.accessKeyId, "s3"));
    } finally {
      restore();
    }
  });
});
