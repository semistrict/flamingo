import { describe, expect, it } from "vitest";
import {
  createId,
  doNames,
  RESERVED_COMMENTS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  type AuthContext,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { env } from "./env.ts";
import { failure, setup } from "./code-setup.ts";

const HR_PAGE_RULES = `
function isOwner() {
  return request.auth != null && request.auth.token.flamingo.is_owner == true;
}
function isHr() {
  return request.auth != null && "hr" in request.auth.token.flamingo.roles;
}
match /flamingo:pages/{pageId} {
  allow get: if isOwner() || resource.data.route == "/" || resource.data.route == "/app" || isHr();
}
`.trim();

function asShellComments(auth: AuthContext): AuthContext {
  return { ...auth, surface: "comments" };
}

async function setupHrScenario(label: string) {
  const t = await setup(label, { owner: "Alice", member: "Bob" });
  const orgId = t.owner.orgId;
  const hrUserId = createId("user");
  await env.MEMBER_DO.getByName(doNames.member(orgId, hrUserId)).upsertMember({
    orgId,
    principalId: hrUserId,
    principalType: "user",
    roles: ["member"],
    dbGrants: ["*"],
  });
  await t.dbStub.setPrincipalRoles(t.owner, hrUserId, ["hr"]);

  const hr: AuthContext = {
    orgId,
    principalType: "user",
    uid: hrUserId,
    issuer: null,
    member: { id: `mem_${orgId}:${hrUserId}`, roles: ["member"], dbGrants: ["*"] },
    dbRoles: ["hr"],
    agent: null,
    session: null,
    claims: { name: "Hannah (HR)" },
    scopes: ["data:read", "data:write"],
  };
  const binding: AuthContext = { ...t.member, bindingId: "MODERATOR" };

  await t.dbStub.rulesApply(t.owner, { rules: HR_PAGE_RULES });

  const publicPage = (await t.dbStub.createRecord(t.owner, RESERVED_PAGES_COLLECTION, {
    route: "/",
    contentType: "text/html; charset=utf-8",
    body: "<!doctype html><html><body><h1>Public Home</h1></body></html>",
  })) as unknown as RecordEnvelope;

  const hrPage = (await t.dbStub.createRecord(t.owner, RESERVED_PAGES_COLLECTION, {
    route: "/hr-review",
    contentType: "text/html; charset=utf-8",
    body: "<!doctype html><html><body><h1>HR Compensation Review</h1></body></html>",
  })) as unknown as RecordEnvelope;

  const publicThread = (await t.dbStub.createRecord(asShellComments(t.owner), RESERVED_COMMENTS_COLLECTION, {
    route: "/",
    status: "open",
    anchor: { type: "page" },
    body: "Public homepage note",
  })) as unknown as RecordEnvelope;

  const hrThread = (await t.dbStub.createRecord(asShellComments(hr), RESERVED_COMMENTS_COLLECTION, {
    route: "/hr-review",
    status: "open",
    anchor: { type: "page" },
    body: "Confidential HR salary calibration",
  })) as unknown as RecordEnvelope;

  const hrReply = (await t.dbStub.createRecord(
    asShellComments(hr),
    `${RESERVED_COMMENTS_COLLECTION}/${hrThread.id}/replies`,
    { body: "Confidential HR follow-up reply" },
  )) as unknown as RecordEnvelope;

  return { ...t, hr, binding, publicPage, hrPage, publicThread, hrThread, hrReply };
}

describe("flamingo:comments page-access fail-closed gating", () => {
  it("(a) fails closed when a restricted page is deleted while a public page exists", async () => {
    const s = await setupHrScenario("deleted-restricted-page");

    // Baseline: HR can read, non-HR cannot
    expect(await s.dbStub.getRecord(s.hr, s.hrThread.path)).not.toBeNull();
    expect((await failure(s.dbStub.getRecord(s.member, s.hrThread.path))).code).toBe("RULE_DENIED");

    // Owner deletes the restricted /hr-review page while public / remains
    await s.dbStub.deleteRecord(s.owner, s.hrPage.path);

    // Non-HR member must NOT gain read/query/create access to /hr-review comments
    expect((await failure(s.dbStub.getRecord(s.member, s.hrThread.path))).code).toBe("RULE_DENIED");
    expect((await failure(s.dbStub.getRecord(s.member, s.hrReply.path))).code).toBe("RULE_DENIED");
    expect(
      (
        await failure(
          s.dbStub.queryRecords(s.member, {
            collection: RESERVED_COMMENTS_COLLECTION,
            collectionGroup: false,
            recursive: false,
            limit: 50,
            explain: false,
          }),
        )
      ).code,
    ).toBe("RULE_DENIED");
    expect(
      (
        await failure(
          s.dbStub.queryRecords(s.member, {
            collection: RESERVED_COMMENTS_COLLECTION,
            collectionGroup: false,
            recursive: false,
            where: { route: "/hr-review" },
            limit: 50,
            explain: false,
          }),
        )
      ).code,
    ).toBe("RULE_DENIED");
    expect(
      (
        await failure(
          s.dbStub.queryRecords(s.member, {
            collection: `${RESERVED_COMMENTS_COLLECTION}/${s.hrThread.id}/replies`,
            collectionGroup: false,
            recursive: false,
            limit: 50,
            explain: false,
          }),
        )
      ).code,
    ).toBe("RULE_DENIED");

    // Positive controls: owner and stored binding still read/manage deleted-route comments
    expect(await s.dbStub.getRecord(s.owner, s.hrThread.path)).not.toBeNull();
    expect(await s.dbStub.getRecord(s.binding, s.hrThread.path)).not.toBeNull();
    const ownerQuery = (await s.dbStub.queryRecords(s.owner, {
      collection: RESERVED_COMMENTS_COLLECTION,
      collectionGroup: false,
      recursive: false,
      where: { route: "/hr-review" },
      limit: 50,
      explain: false,
    })) as unknown as QueryResponse;
    expect(ownerQuery.records.map((r) => r.id)).toEqual([s.hrThread.id]);

    // Positive controls: non-HR member still reads/creates comments on public /
    expect(await s.dbStub.getRecord(s.member, s.publicThread.path)).not.toBeNull();
    const publicQuery = (await s.dbStub.queryRecords(s.member, {
      collection: RESERVED_COMMENTS_COLLECTION,
      collectionGroup: false,
      recursive: false,
      where: { route: "/" },
      limit: 50,
      explain: false,
    })) as unknown as QueryResponse;
    expect(publicQuery.records.map((r) => r.id)).toEqual([s.publicThread.id]);
    const memberPublicComment = (await s.dbStub.createRecord(
      asShellComments(s.member),
      RESERVED_COMMENTS_COLLECTION,
      {
        route: "/",
        status: "open",
        anchor: { type: "page" },
        body: "Public feedback still allowed",
      },
    )) as unknown as RecordEnvelope;
    expect(memberPublicComment.data.route).toBe("/");
  });

  it("(b) fails closed when a restricted page route is renamed", async () => {
    const s = await setupHrScenario("renamed-restricted-page");

    // Owner renames /hr-review to /hr-review-2025
    await s.dbStub.updateRecord(s.owner, s.hrPage.path, { route: "/hr-review-2025" });

    // Comments still referencing /hr-review must fail closed for non-HR members
    expect((await failure(s.dbStub.getRecord(s.member, s.hrThread.path))).code).toBe("RULE_DENIED");
    expect((await failure(s.dbStub.getRecord(s.member, s.hrReply.path))).code).toBe("RULE_DENIED");
    expect(
      (
        await failure(
          s.dbStub.queryRecords(s.member, {
            collection: RESERVED_COMMENTS_COLLECTION,
            collectionGroup: false,
            recursive: false,
            limit: 50,
            explain: false,
          }),
        )
      ).code,
    ).toBe("RULE_DENIED");
    expect(
      (
        await failure(
          s.dbStub.queryRecords(s.member, {
            collection: RESERVED_COMMENTS_COLLECTION,
            collectionGroup: false,
            recursive: false,
            where: { route: "/hr-review" },
            limit: 50,
            explain: false,
          }),
        )
      ).code,
    ).toBe("RULE_DENIED");

    // Owner and stored binding still retain access
    expect(await s.dbStub.getRecord(s.owner, s.hrThread.path)).not.toBeNull();
    expect(await s.dbStub.getRecord(s.binding, s.hrThread.path)).not.toBeNull();

    // Non-HR member can still list public / comments
    const publicQuery = (await s.dbStub.queryRecords(s.member, {
      collection: RESERVED_COMMENTS_COLLECTION,
      collectionGroup: false,
      recursive: false,
      where: { route: "/" },
      limit: 50,
      explain: false,
    })) as unknown as QueryResponse;
    expect(publicQuery.records.map((r) => r.id)).toEqual([s.publicThread.id]);
  });

  it("(c) never falls back to a public spaFallback page when gating comments on a deleted restricted page", async () => {
    const s = await setupHrScenario("spa-fallback-restricted-page");

    // Add a public SPA fallback page
    await s.dbStub.createRecord(s.owner, RESERVED_PAGES_COLLECTION, {
      route: "/app",
      spaFallback: true,
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><html><body><h1>Public SPA</h1></body></html>",
    });

    // Delete the restricted /hr-review page
    await s.dbStub.deleteRecord(s.owner, s.hrPage.path);

    // Non-HR member must NOT be granted access to /hr-review comments via the public spaFallback page
    expect((await failure(s.dbStub.getRecord(s.member, s.hrThread.path))).code).toBe("RULE_DENIED");
    expect((await failure(s.dbStub.getRecord(s.member, s.hrReply.path))).code).toBe("RULE_DENIED");
    expect(
      (
        await failure(
          s.dbStub.queryRecords(s.member, {
            collection: RESERVED_COMMENTS_COLLECTION,
            collectionGroup: false,
            recursive: false,
            where: { route: "/hr-review" },
            limit: 50,
            explain: false,
          }),
        )
      ).code,
    ).toBe("RULE_DENIED");
    expect(
      (
        await failure(
          s.dbStub.queryRecords(s.member, {
            collection: RESERVED_COMMENTS_COLLECTION,
            collectionGroup: false,
            recursive: false,
            limit: 50,
            explain: false,
          }),
        )
      ).code,
    ).toBe("RULE_DENIED");

    // Owner and binding still read comments; non-HR member still reads /app and /
    expect(await s.dbStub.getRecord(s.owner, s.hrThread.path)).not.toBeNull();
    expect(await s.dbStub.getRecord(s.binding, s.hrThread.path)).not.toBeNull();
    const spaComment = (await s.dbStub.createRecord(asShellComments(s.member), RESERVED_COMMENTS_COLLECTION, {
      route: "/app",
      status: "open",
      anchor: { type: "page" },
      body: "Comment on exact /app route works",
    })) as unknown as RecordEnvelope;
    expect(await s.dbStub.getRecord(s.member, spaComment.path)).not.toBeNull();
  });

  it("(d) fails closed for orphaned replies whose parent thread was deleted", async () => {
    const s = await setupHrScenario("orphaned-reply");

    // Delete the parent thread directly, leaving an orphaned reply at flamingo:comments/<T>/replies/<R>
    await s.dbStub.deleteRecord(s.owner, s.hrThread.path);

    // Non-HR member must NOT read or query the orphaned reply via any access path
    expect((await failure(s.dbStub.getRecord(s.member, s.hrReply.path))).code).toBe("RULE_DENIED");
    expect(
      (
        await failure(
          s.dbStub.queryRecords(s.member, {
            collection: `${RESERVED_COMMENTS_COLLECTION}/${s.hrThread.id}/replies`,
            collectionGroup: false,
            recursive: false,
            limit: 50,
            explain: false,
          }),
        )
      ).code,
    ).toBe("RULE_DENIED");
    expect(
      (
        await failure(
          s.dbStub.queryRecords(s.member, {
            collection: RESERVED_COMMENTS_COLLECTION,
            collectionGroup: false,
            recursive: true,
            limit: 50,
            explain: false,
          }),
        )
      ).code,
    ).toBe("RULE_DENIED");
    expect(
      (
        await failure(
          s.dbStub.queryRecords(s.member, {
            collection: "replies",
            collectionGroup: true,
            recursive: false,
            limit: 50,
            explain: false,
          }),
        )
      ).code,
    ).toBe("RULE_DENIED");

    // Owner and stored binding can still read and clean up the orphaned reply
    expect(await s.dbStub.getRecord(s.owner, s.hrReply.path)).not.toBeNull();
    expect(await s.dbStub.getRecord(s.binding, s.hrReply.path)).not.toBeNull();
    const ownerOrphans = (await s.dbStub.queryRecords(s.owner, {
      collection: `${RESERVED_COMMENTS_COLLECTION}/${s.hrThread.id}/replies`,
      collectionGroup: false,
      recursive: false,
      limit: 50,
      explain: false,
    })) as unknown as QueryResponse;
    expect(ownerOrphans.records.map((r) => r.id)).toEqual([s.hrReply.id]);
    await s.dbStub.deleteRecord(s.owner, s.hrReply.path);
    expect(await s.dbStub.getRecord(s.owner, s.hrReply.path)).toBeNull();
  });

  it("preserves root comments collection queries on an empty database with no pages yet", async () => {
    const t = await setup("empty-db-comments");

    // Default rules allow org members to list flamingo:pages, so querying empty flamingo:comments succeeds
    const emptyRes = (await t.dbStub.queryRecords(t.member, {
      collection: RESERVED_COMMENTS_COLLECTION,
      collectionGroup: false,
      recursive: false,
      limit: 50,
      explain: false,
    })) as unknown as QueryResponse;
    expect(emptyRes.records).toEqual([]);

    // If flamingo:pages list is restricted to owners, querying even empty flamingo:comments is denied
    await t.dbStub.rulesApply(t.owner, {
      rules: `
function isOwner() {
  return request.auth != null && request.auth.token.flamingo.is_owner == true;
}
match /flamingo:pages/{pageId} {
  allow read: if isOwner();
}
      `.trim(),
    });
    expect(
      (
        await failure(
          t.dbStub.queryRecords(t.member, {
            collection: RESERVED_COMMENTS_COLLECTION,
            collectionGroup: false,
            recursive: false,
            limit: 50,
            explain: false,
          }),
        )
      ).code,
    ).toBe("RULE_DENIED");
  });
});
