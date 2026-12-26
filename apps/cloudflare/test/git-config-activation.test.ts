import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  type AuthContext,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { env } from "./env.ts";
import { holdAlarms, runAlarm } from "./encryption-helpers.ts";
import { deployTestConfigDo } from "./git-site-helper.ts";

async function setupDatabase(label: string) {
  const orgId = createId("org");
  const ownerId = createId("user");
  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({ orgId, name: `Git Config Org ${label}`, opsLimit: 100_000 });

  const memberStub = env.MEMBER_DO.getByName(doNames.member(orgId, ownerId));
  await memberStub.upsertMember({
    orgId,
    principalId: ownerId,
    principalType: "user",
    roles: ["member"],
    siteGrants: ["*"],
  });

  const dbMeta = await orgStub.createDatabase({ name: `git-cfg-${label}`, ownerId });
  const dbStub = env.DATABASE_DO.getByName(doNames.site(orgId, dbMeta.id));
  await holdAlarms(dbStub);

  const ownerAuth: AuthContext = {
    orgId,
    principalType: "user",
    uid: ownerId,
    issuer: null,
    member: { id: `mem_${orgId}:${ownerId}`, roles: ["member"], siteGrants: ["*"] },
    siteRoles: ["owner"],
    agent: null,
    session: null,
    claims: { name: "Owner" },
    scopes: ["*"],
  };

  return { orgId, ownerId, databaseId: dbMeta.id, dbStub, ownerAuth };
}

/** A database and someone else who can open the site, with no role of their own. */
async function setupWithMember(label: string) {
  const database = await setupDatabase(label);
  const { orgId, ownerAuth } = database;
  const uid = createId("user");
  const membership = { roles: ["member"], siteGrants: ["*"] };
  await env.MEMBER_DO.getByName(doNames.member(orgId, uid)).upsertMember({
    orgId,
    principalId: uid,
    principalType: "user",
    ...membership,
  });
  const memberAuth: AuthContext = {
    ...ownerAuth,
    uid,
    member: { id: `mem_${orgId}:${uid}`, ...membership },
    siteRoles: [],
    claims: { name: "Member" },
  };
  return { ...database, memberAuth };
}

/** Store the site's rules as a version of Flamingo did that did not know these `fields` yet. */
async function storeRulesWithout(dbStub: Awaited<ReturnType<typeof setupDatabase>>["dbStub"], ...fields: string[]) {
  await runInDurableObject(dbStub, (instance, state) => {
    for (const field of fields) state.storage.sql.exec("UPDATE _rules SET bundle_json = json_remove(bundle_json, ?)", `$.${field}`);
    (instance as unknown as { stores: { rulesStore: { invalidateCache(): void } } }).stores.rulesStore.invalidateCache();
  });
}

const VALID_GREETER = `export default class Greeter {
  async hello(name: string): Promise<string> {
    return "hi " + name;
  }
}`;

describe("Wave 3B — Git-Only Config Activation (Rules, Indexes, APIs, Bindings)", () => {
  it("rejects invalid flamingo.rules or invalid bindings/*.ts on git push without mutating active rules, bindings, or refs/heads/main", async () => {
    const { dbStub, ownerAuth } = await setupDatabase("reject-invalid");

    const initialRules = `match /docs/{id} {
  allow read: if request.auth != null;
}
`;
    const initialPush = await deployTestConfigDo(dbStub, ownerAuth, {
      rules: initialRules,
      bindings: {
        GREETER: { description: "Greets users.", source: VALID_GREETER },
      },
    });

    const activeBefore = await dbStub.rulesGet(ownerAuth);
    expect(activeBefore.rules).toBe(initialRules);
    expect(activeBefore.version).toBe(2);
    expect((await dbStub.listBindings(ownerAuth)).map((b) => b.name)).toEqual(["GREETER"]);

    // 1. Invalid flamingo.rules rejects push atomically
    await expect(
      deployTestConfigDo(dbStub, ownerAuth, {
        rules: `match /docs/{id} {\n  allow read: if unknownIdent;\n}\n`,
      }),
    ).rejects.toThrow(/Unknown variable 'unknownIdent'/);

    // Active rules, bindings, and refs/heads/main are untouched
    const afterBadRules = await dbStub.rulesGet(ownerAuth);
    expect(afterBadRules.version).toBe(2);
    expect(afterBadRules.rules).toBe(initialRules);
    expect((await dbStub.listBindings(ownerAuth)).map((b) => b.name)).toEqual(["GREETER"]);
    const mainAfterBadRules = await runInDurableObject(dbStub, (_instance, state) =>
      state.storage.sql
        .exec<{ oid: string }>("SELECT oid FROM _git_refs WHERE name = 'refs/heads/main'")
        .one().oid,
    );
    expect(mainAfterBadRules).toBe(initialPush.commitOid);

    // 2. Invalid bindings/*.ts (syntax error, non-class export, empty class) rejects push atomically
    for (const badSource of [
      "export default class Broken { oops(: string) {} }",
      "export default async function () { return 1; }",
      "export default class Empty {}",
    ]) {
      await expect(
        deployTestConfigDo(dbStub, ownerAuth, {
          bindings: {
            BROKEN: { description: "Invalid binding.", source: badSource },
          },
        }),
      ).rejects.toThrow(/gitReceivePack failed/);
    }

    const afterBadBindings = await dbStub.rulesGet(ownerAuth);
    expect(afterBadBindings.version).toBe(2);
    expect(afterBadBindings.rules).toBe(initialRules);
    expect((await dbStub.listBindings(ownerAuth)).map((b) => b.name)).toEqual(["GREETER"]);
    const mainAfterBadBindings = await runInDurableObject(dbStub, (_instance, state) =>
      state.storage.sql
        .exec<{ oid: string }>("SELECT oid FROM _git_refs WHERE name = 'refs/heads/main'")
        .one().oid,
    );
    expect(mainAfterBadBindings).toBe(initialPush.commitOid);
  });

  it("takes each module in bindings/ for a binding that flamingo.jsonc need not name", async () => {
    const { dbStub, ownerAuth } = await setupDatabase("by-convention");
    await deployTestConfigDo(dbStub, ownerAuth, {
      rules: "",
      files: {
        "bindings/guest-greeter.ts": `// Not what it is for.\nconst HI = "hi ";\n\n/**\n * Greets guests\n * by name.\n *\n * And more.\n */\n${VALID_GREETER}`,
        "bindings/plain.ts": VALID_GREETER,
        "bindings/plain.test.ts": "not a binding",
      },
    });
    expect((await dbStub.listBindings(ownerAuth)).map(({ name, definition }) => [name, definition.description])).toEqual([
      ["GUEST_GREETER", "Greets guests by name."],
      ["PLAIN", "Stored binding PLAIN"],
    ]);
  });

  it("activates valid flamingo.rules + index specs, bumps accessResyncSeq, and rebuilds indexes", async () => {
    const { dbStub, ownerAuth } = await setupDatabase("activate-indexes");

    // Seed records before declaring indexes so rebuild backfill is exercised
    await dbStub.createRecord(ownerAuth, "items", { status: "open", title: "A" }, { id: "i1" });
    await dbStub.createRecord(ownerAuth, "items", { status: "closed", title: "B" }, { id: "i2" });
    await dbStub.createRecord(ownerAuth, "items", { status: "open", title: "C" }, { id: "i3" });

    const seqBefore = await runInDurableObject(dbStub, (_instance, state) => {
      const row = state.storage.sql
        .exec<{ v: string }>("SELECT v FROM _meta WHERE k = 'access_resync_seq'")
        .toArray()[0];
      return row ? Number(row.v) : 0;
    });

    const newRules = `match /items/{itemId} {
  allow read, write: if request.auth != null;
}
`;
    await deployTestConfigDo(dbStub, ownerAuth, {
      rules: newRules,
      indexedFields: [{ match: "items/{itemId}", fields: ["status"] }],
    });

    const active = await dbStub.rulesGet(ownerAuth);
    expect(active.version).toBe(2);
    expect(active.rules).toBe(newRules);
    expect(active.indexedFields).toEqual([{ match: "items/{itemId}", fields: ["status"] }]);

    const seqAfter = await runInDurableObject(dbStub, (_instance, state) => {
      const row = state.storage.sql
        .exec<{ v: string }>("SELECT v FROM _meta WHERE k = 'access_resync_seq'")
        .toArray()[0];
      return row ? Number(row.v) : 0;
    });
    expect(seqAfter).toBeGreaterThan(seqBefore);

    // Run index rebuild alarms until the new index serves the query
    let usedIndex: string | undefined;
    for (let i = 0; i < 10; i++) {
      const res = (await dbStub.queryRecords(ownerAuth, {
        collection: "items",
        collectionGroup: false,
        where: { status: "open" },
        limit: 10,
        explain: true,
      })) as unknown as QueryResponse;
      if (res.explain?.indexUsed === "idx_entries_col_field(status)") {
        usedIndex = res.explain.indexUsed;
        expect(res.records.map((r) => r.id).sort()).toEqual(["i1", "i3"]);
        break;
      }
      await runAlarm(dbStub);
    }
    expect(usedIndex).toBe("idx_entries_col_field(status)");
  });

  it("drops _api_connections and clears bound secrets when an API manifest's hosts or OAuth binding changes via Git push", async () => {
    const { dbStub, ownerAuth } = await setupDatabase("anti-exfil");

    // 1. Deploy headers API + OAuth API via Git and seal runtime secrets + OAuth connection
    await deployTestConfigDo(dbStub, ownerAuth, {
      apis: {
        hdr: {
          name: "Header API",
          hosts: ["hdr-a.example.com"],
          paths: ["/v1/"],
          methods: ["GET"],
          auth: {
            type: "headers",
            headers: { Authorization: { $secret: "Bearer hdr_secret_1111" } },
            query: {},
          },
        },
        oauth: {
          name: "OAuth API",
          hosts: ["oauth-a.example.com"],
          paths: ["/v1/"],
          methods: ["GET"],
          auth: {
            type: "oauth2",
            authorizeUrl: "https://auth-a.example.com/authorize",
            tokenUrl: "https://auth-a.example.com/token",
            scopes: ["read"],
            clientId: "cid_1",
            clientSecret: { $secret: "oauth_secret_2222" },
            tokens: "viewer",
          },
        },
      },
    });

    const oauthPrep = await dbStub.apiOAuthStart(ownerAuth, "oauth");
    await dbStub.storeApiConnection(
      ownerAuth,
      "oauth",
      oauthPrep.principal,
      {
        accessToken: "tok_access_1",
        refreshToken: "tok_refresh_1",
        expiresAt: Date.now() + 3600_000,
        scopes: ["read"],
      },
      oauthPrep.binding,
    );

    const initialCounts = await runInDurableObject(dbStub, (_instance, state) => ({
      hdrSecrets: state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM _secrets WHERE record_path = 'flamingo:apis/hdr'")
        .one().n,
      oauthSecrets: state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM _secrets WHERE record_path = 'flamingo:apis/oauth'")
        .one().n,
      oauthConns: state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM _api_connections WHERE api_id = 'oauth'")
        .one().n,
    }));
    expect(initialCounts).toEqual({ hdrSecrets: 1, oauthSecrets: 1, oauthConns: 1 });

    // 2. Non-binding edit (adding a path on the same host) preserves secrets and connections
    await deployTestConfigDo(dbStub, ownerAuth, {
      apis: {
        hdr: {
          name: "Header API",
          hosts: ["hdr-a.example.com"],
          paths: ["/v1/", "/v2/"],
          methods: ["GET"],
          auth: { type: "headers", headers: { Authorization: null }, query: {} },
        },
        oauth: {
          name: "OAuth API",
          hosts: ["oauth-a.example.com"],
          paths: ["/v1/", "/v2/"],
          methods: ["GET"],
          auth: {
            type: "oauth2",
            authorizeUrl: "https://auth-a.example.com/authorize",
            tokenUrl: "https://auth-a.example.com/token",
            scopes: ["read"],
            clientId: "cid_1",
            clientSecret: null,
            tokens: "viewer",
          },
        },
      },
    });

    const afterPathEditCounts = await runInDurableObject(dbStub, (_instance, state) => ({
      hdrSecrets: state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM _secrets WHERE record_path = 'flamingo:apis/hdr'")
        .one().n,
      oauthSecrets: state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM _secrets WHERE record_path = 'flamingo:apis/oauth'")
        .one().n,
      oauthConns: state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM _api_connections WHERE api_id = 'oauth'")
        .one().n,
    }));
    expect(afterPathEditCounts).toEqual({ hdrSecrets: 1, oauthSecrets: 1, oauthConns: 1 });

    // 3. Changing hosts (anti-exfiltration boundary) drops _api_connections and clears all bound secrets
    await deployTestConfigDo(dbStub, ownerAuth, {
      apis: {
        hdr: {
          name: "Header API",
          hosts: ["hdr-b.example.com"],
          paths: ["/v1/", "/v2/"],
          methods: ["GET"],
          auth: { type: "headers", headers: { Authorization: null }, query: {} },
        },
        oauth: {
          name: "OAuth API",
          hosts: ["oauth-b.example.com"],
          paths: ["/v1/", "/v2/"],
          methods: ["GET"],
          auth: {
            type: "oauth2",
            authorizeUrl: "https://auth-a.example.com/authorize",
            tokenUrl: "https://auth-a.example.com/token",
            scopes: ["read"],
            clientId: "cid_1",
            clientSecret: null,
            tokens: "viewer",
          },
        },
      },
    });

    const afterHostChangeCounts = await runInDurableObject(dbStub, (_instance, state) => ({
      hdrSecrets: state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM _secrets WHERE record_path = 'flamingo:apis/hdr'")
        .one().n,
      oauthSecrets: state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM _secrets WHERE record_path = 'flamingo:apis/oauth'")
        .one().n,
      oauthConns: state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM _api_connections WHERE api_id = 'oauth'")
        .one().n,
    }));
    expect(afterHostChangeCounts).toEqual({ hdrSecrets: 0, oauthSecrets: 0, oauthConns: 0 });

    const listed = (await dbStub.listInstalledApis(ownerAuth)) as unknown as Array<{
      id: string;
      data: Record<string, unknown>;
    }>;
    expect(listed.find((a) => a.id === "hdr")?.data.auth).toEqual({
      type: "headers",
      headers: { Authorization: null },
      query: {},
    });
    expect(listed.find((a) => a.id === "oauth")?.data.auth).toMatchObject({
      type: "oauth2",
      clientSecret: null,
    });
  });

  it("leaves closed what older rules say nothing about, until a push changes the rules", async () => {
    const { dbStub, ownerAuth, memberAuth } = await setupWithMember("before-defaults");
    const rules = "match /docs/{id} {\n  allow read: if request.auth != null;\n}\n";
    await deployTestConfigDo(dbStub, ownerAuth, { rules });
    await dbStub.batch(ownerAuth, [{ op: "create", collection: "claims", id: "c1", data: { token: "t" } }]);
    const readClaim = async () => await dbStub.getRecord(memberAuth, "claims/c1");
    expect(await readClaim()).toMatchObject({ data: { token: "t" } });

    // As the site was stored by a version of Flamingo without default rules.
    await storeRulesWithout(dbStub, "defaults", "invokeDefault");
    await expect(readClaim()).rejects.toThrow("denied by rules");
    expect((await dbStub.rulesGet(ownerAuth)).defaults).toBe(false);
    expect((await dbStub.securityAudit(ownerAuth)).checks.map(({ id }) => id)).toEqual(["rules.before_defaults"]);

    // A push about something else, even one that stores the rules again, opens nothing.
    await deployTestConfigDo(dbStub, ownerAuth, { files: { "README.md": "Docs" } });
    await deployTestConfigDo(dbStub, ownerAuth, { indexedFields: [{ match: "docs/{id}", fields: ["state"] }] });
    await expect(readClaim()).rejects.toThrow("denied by rules");

    await deployTestConfigDo(dbStub, ownerAuth, { rules: `// Edited\n${rules}` });
    expect((await dbStub.rulesGet(ownerAuth)).defaults).toBe(true);
    expect(await readClaim()).toMatchObject({ data: { token: "t" } });
  });

  it("leaves an older site's APIs and bindings to its owners, and names them, until a push changes the rules", async () => {
    const { dbStub, ownerAuth, memberAuth } = await setupWithMember("before-invoke-default");
    const rules = "match /flamingo:bindings/OPEN {\n  allow invoke: if true;\n}\n";
    const binding = { source: "export default class { async hello() { return 'hello'; } }" };
    await deployTestConfigDo(dbStub, ownerAuth, {
      rules,
      apis: { weather: { hosts: ["api.example.com"], auth: { type: "none" } } },
      bindings: { OPEN: binding, NIGHTLY: binding },
    });
    const usable = async (auth: AuthContext) => (await dbStub.listCodeBindings(auth)).map(({ name }) => name);
    expect(await usable(memberAuth)).toEqual(["NIGHTLY", "OPEN"]);

    // As the site was stored while documents had default rules, but `invoke` had none.
    await storeRulesWithout(dbStub, "invokeDefault");
    expect(await usable(memberAuth)).toEqual(["OPEN"]);
    expect(await usable(ownerAuth)).toEqual(["NIGHTLY", "OPEN"]);
    expect(await dbStub.rulesGet(ownerAuth)).toMatchObject({ defaults: true, invokeDefault: false });
    expect((await dbStub.securityAudit(ownerAuth)).checks.map(({ state, target }) => [state, target])).toEqual([
      ["warn", "flamingo:apis/weather"],
      ["warn", "flamingo:bindings/NIGHTLY"],
    ]);

    await deployTestConfigDo(dbStub, ownerAuth, { files: { "README.md": "Docs" } });
    await deployTestConfigDo(dbStub, ownerAuth, { indexedFields: [{ match: "docs/{id}", fields: ["state"] }] });
    expect(await usable(memberAuth)).toEqual(["OPEN"]);

    await deployTestConfigDo(dbStub, ownerAuth, { rules: `// Edited\n${rules}` });
    expect(await usable(memberAuth)).toEqual(["NIGHTLY", "OPEN"]);
    expect((await dbStub.securityAudit(ownerAuth)).state).toBe("pass");
  });

  it("does not revert Git-deployed Security Rules when rolling back a data checkpoint", async () => {
    const { dbStub, ownerAuth } = await setupDatabase("checkpoint-preserves-rules");

    const rulesV2 = `match /notes/{id} {
  allow read: if request.auth != null;
}
`;
    await deployTestConfigDo(dbStub, ownerAuth, { rules: rulesV2 });
    await dbStub.createRecord(ownerAuth, "notes", { title: "v1" }, { id: "n1" });
    expect((await dbStub.rulesGet(ownerAuth)).version).toBe(2);

    // Create a data checkpoint while rules are at v2
    const cp = await dbStub.createCheckpoint(ownerAuth);

    // Mutate data AND push new Git Security Rules v3
    await dbStub.updateRecord(ownerAuth, "notes/n1", { title: "v2" });
    await dbStub.createRecord(ownerAuth, "notes", { title: "added-after-cp" }, { id: "n2" });
    const rulesV3 = `match /notes/{id} {
  allow read, write: if request.auth != null;
}
`;
    await deployTestConfigDo(dbStub, ownerAuth, { rules: rulesV3 });
    expect((await dbStub.rulesGet(ownerAuth)).version).toBe(3);

    // Roll back to the checkpoint: data reverts, Git-deployed rules stay at v3!
    await dbStub.rollbackToCheckpoint(ownerAuth, cp.checkpointId);

    const n1 = (await dbStub.getRecord(ownerAuth, "notes/n1")) as unknown as RecordEnvelope | null;
    const n2 = (await dbStub.getRecord(ownerAuth, "notes/n2")) as unknown as RecordEnvelope | null;
    expect(n1?.data).toEqual({ title: "v1" });
    expect(n2).toBeNull();

    const activeAfterRollback = await dbStub.rulesGet(ownerAuth);
    expect(activeAfterRollback.version).toBe(3);
    expect(activeAfterRollback.rules).toBe(rulesV3);
  });
});
