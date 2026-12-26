import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import { doNames, type ApiAccessContext, type AuthContext } from "@flamingo/protocol";
import { readFormMessage, readShellMessage, toMessage } from "../src/lib/connection-setup-frame.ts";
import { consoleOriginFor } from "../src/lib/site-url.ts";
import { shellCsp } from "../src/sites/security.ts";
import { env } from "./env.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";
import { deployTestConfigDo } from "./git-site-helper.ts";

it("serves the form that sets up a site's connection to be framed by Flamingo alone", async () => {
  fakeBouncer.reset();
  const restore = fakeBouncer.install();
  try {
    const roles = ["admin"];
    const id_token = fakeBouncer.signIdToken({
      sub: "setup-admin", name: "setup-admin", org_id: "org_setup_page", org_name: "Setup", roles, permissions: ["site:manage"],
    });
    const headers = { Cookie: await fakeBouncer.signIn({ id_token }), Origin: APP_ORIGIN, "X-Flamingo-Site": "1" };
    const me = await (await SELF.fetch(`${APP_ORIGIN}/auth/me`, { headers })).json<{ user: { id: string }; org: { orgId: string } }>();
    const { user: { id: uid }, org: { orgId } } = me;
    const auth: AuthContext = {
      uid, orgId, member: { id: `mem_${orgId}:${uid}`, roles, siteGrants: ["*"] },
      siteRoles: [], principalType: "user", claims: {}, session: null, agent: null, scopes: ["*"], issuer: null,
    };
    const { id } = await env.ORG_DO.getByName(doNames.org(orgId)).createDatabase({ name: "Ops board", ownerId: uid });
    await deployTestConfigDo(env.DATABASE_DO.getByName(doNames.site(orgId, id)), auth, {
      apis: {
        aws: { hosts: ["s3.us-east-1.amazonaws.com"], paths: ["/"], methods: ["GET"], auth: { type: "connection", name: "aws" } },
      },
    });

    const access = await (await SELF.fetch(`${APP_ORIGIN}/v1/orgs/${orgId}/sites/${id}/apis/aws/access`, { headers })).json<ApiAccessContext>();
    expect(access).toMatchObject({ grantState: "needs_setup", setupFormUrl: `${APP_ORIGIN}/console/connect/${id}/aws` });
    const open = async (cookie: Record<string, string>) => {
      const res = await SELF.fetch(access.setupFormUrl!, { headers: { ...cookie, Accept: "text/html" } });
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Security-Policy")).toMatch(/^frame-ancestors 'self'/);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      return res.text();
    };
    const form = await open({ Cookie: headers.Cookie });
    expect(form).toContain("Access key");
    expect(form).toContain("Create and review access");
    expect(form).not.toContain("Privacy Policy");
    expect(await open({})).toContain("Sign in to Flamingo");

    await SELF.fetch(`${APP_ORIGIN}/v1/orgs/${orgId}/connections`, {
      method: "POST",
      headers,
      redirect: "manual",
      body: new URLSearchParams({
        uid, action: "create", name: "aws", kind: "aws_access_key", preset: "aws", region: "us-east-1",
        awsAccessKeyId: "AKIAIOSFODNN7EXAMPLE", awsSecretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      }),
    });
    expect(await open({ Cookie: headers.Cookie })).toContain("This connection is set up");
  } finally {
    restore();
  }
});

it("frames the form from the apex on an organization's subdomain", () => {
  const settings = { PUBLIC_ORIGIN: "https://flamingo.example.com", SITE_SUBDOMAIN_BASE: "flamingo.example.com" };
  const shell = new URL("https://acme.flamingo.example.com/board/");
  const consoleOrigin = consoleOriginFor(settings, shell);
  expect(consoleOrigin).toBe("https://flamingo.example.com");
  expect(shellCsp(shell, consoleOrigin)).toContain("frame-src 'self' https://flamingo.example.com;");
  // A preview of the Worker serves its own Console, whatever the public one is.
  const preview = new URL("https://pr-1.example.workers.dev/sites/org/site/");
  expect(consoleOriginFor(settings, preview)).toBe(preview.origin);
  expect(shellCsp(preview, preview.origin)).toContain("frame-src 'self';");
});

it("reads only the messages the shell and the form have for each other", () => {
  expect(readFormMessage(toMessage({ event: "height", height: 480.2 }))).toEqual({ event: "height", height: 481 });
  expect(readFormMessage(toMessage({ event: "saved" }))).toEqual({ event: "saved" });
  expect(readShellMessage(toMessage({ appearance: "dark" }))).toEqual({ appearance: "dark" });
  for (const other of [null, "saved", { event: "saved" }, { type: "flamingo:connection-setup", event: "approve" }, toMessage({ event: "height", height: 0 })]) {
    expect(readFormMessage(other)).toBeNull();
  }
  expect(readShellMessage(toMessage({ event: "ready" }))).toBeNull();
});
