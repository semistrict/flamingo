import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  doNames,
  RESERVED_COMMENTS_COLLECTION,
  type AuthContext,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type {
  ConsoleCommentReply,
  ConsoleCommentThread,
  ConsoleDatabaseCommentsResponse,
} from "../src/api/console-comments-api.ts";
import type { DatabaseInspectorOverview } from "../src/dos/database-lifecycle.ts";
import { deriveUserId } from "../src/bouncer.ts";
import { env } from "./env.ts";
import { APP_ORIGIN, BOUNCER_ISSUER, fakeBouncer } from "./fake-bouncer.ts";

function sameOriginHeaders(cookie: string, withJson = false): Record<string, string> {
  return {
    Cookie: cookie,
    Origin: APP_ORIGIN,
    ...(withJson ? { "Content-Type": "application/json" } : {}),
  };
}

async function setupConsoleUsers(bouncerOrgId: string, prefix: string) {
  const adminSub = `${prefix}_admin`;
  const ownerSub = `${prefix}_owner`;
  const memberSub = `${prefix}_member`;
  const guestSub = `${prefix}_guest`;

  // Sequential signIn calls (fakeBouncer uses stateful per-sign-in cookies)
  const adminCookie = await fakeBouncer.signIn({
    id_token: fakeBouncer.signIdToken({
      sub: adminSub,
      name: "Ada Admin",
      org_id: bouncerOrgId,
      org_name: `${prefix} Org`,
      role: "admin",
      roles: ["admin"],
      permissions: ["db:manage"],
    }),
  });
  const ownerCookie = await fakeBouncer.signIn({
    id_token: fakeBouncer.signIdToken({
      sub: ownerSub,
      name: "Owen Owner",
      org_id: bouncerOrgId,
      org_name: `${prefix} Org`,
      role: "member",
      roles: ["member"],
      permissions: ["db:manage"],
    }),
  });
  const memberCookie = await fakeBouncer.signIn({
    id_token: fakeBouncer.signIdToken({
      sub: memberSub,
      name: "Maya Member",
      org_id: bouncerOrgId,
      org_name: `${prefix} Org`,
      role: "member",
      roles: ["member"],
      permissions: ["db:manage"],
    }),
  });
  const guestCookie = await fakeBouncer.signIn({
    id_token: fakeBouncer.signIdToken({
      sub: guestSub,
      name: "Gary Guest",
      org_id: bouncerOrgId,
      org_name: `${prefix} Org`,
      role: "guest",
      roles: ["guest"],
      permissions: [],
    }),
  });

  const ownerUid = await deriveUserId(BOUNCER_ISSUER, ownerSub);
  const memberUid = await deriveUserId(BOUNCER_ISSUER, memberSub);

  const createDbRes = await SELF.fetch(`${APP_ORIGIN}/api/console/databases`, {
    method: "POST",
    headers: sameOriginHeaders(ownerCookie, true),
    body: JSON.stringify({ name: "Comments Moderation DB" }),
  });
  expect(createDbRes.status).toBe(201);
  const dbMeta = (await createDbRes.json()) as {
    id: string;
    orgId: string;
    name: string;
    slug: string | null;
  };

  return { adminCookie, ownerCookie, memberCookie, guestCookie, ownerUid, memberUid, dbMeta };
}

describe("Console Comments Moderation API", () => {
  it(
    "enforces 401/403 owner authz and supports grouped listing, resolve/reopen, reply delete, and cascading thread delete",
    { timeout: 30_000 },
    async () => {
      fakeBouncer.reset();
      const restore = fakeBouncer.install();
      try {
        const {
          adminCookie,
          ownerCookie,
          memberCookie,
          guestCookie,
          ownerUid,
          memberUid,
          dbMeta,
        } = await setupConsoleUsers("org_console_comments_api", "sub_ccomments");

        const commentsUrl = `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/comments`;
        const dbStub = env.DATABASE_DO.getByName(doNames.database(dbMeta.orgId, dbMeta.id));

        const ownerShellAuth: AuthContext = {
          orgId: dbMeta.orgId,
          principalType: "user",
          uid: ownerUid,
          issuer: BOUNCER_ISSUER,
          member: { id: `mem_${dbMeta.orgId}:${ownerUid}`, roles: ["member"], dbGrants: ["*"] },
          dbRoles: ["owner"],
          agent: null,
          session: null,
          claims: { name: "Owen Owner" },
          scopes: ["*"],
          surface: "comments",
        };
        const memberShellAuth: AuthContext = {
          orgId: dbMeta.orgId,
          principalType: "user",
          uid: memberUid,
          issuer: BOUNCER_ISSUER,
          member: { id: `mem_${dbMeta.orgId}:${memberUid}`, roles: ["member"], dbGrants: ["*"] },
          dbRoles: [],
          agent: null,
          session: null,
          claims: { name: "Maya Member" },
          scopes: ["*"],
          surface: "comments",
        };
        const namedAgentAuth: AuthContext = {
          orgId: dbMeta.orgId,
          principalType: "user",
          uid: ownerUid,
          issuer: BOUNCER_ISSUER,
          member: { id: `mem_${dbMeta.orgId}:${ownerUid}`, roles: ["member"], dbGrants: ["*"] },
          dbRoles: ["owner"],
          agent: null,
          actorAgent: { id: "agt_triage", name: "Triage Bot", handle: "triage-bot", kind: "coding" },
          session: null,
          claims: { name: "Owen Owner" },
          scopes: ["*"],
        };

        // Seed hosted pages and two comment threads with replies and reactions.
        await dbStub.createRecord(ownerShellAuth, "flamingo:pages", {
          route: "/",
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><html><body><h1>Home</h1></body></html>",
        });
        await dbStub.createRecord(ownerShellAuth, "flamingo:pages", {
          route: "/pricing",
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><html><body><h1>Pricing</h1></body></html>",
        });

        const thread1 = (await dbStub.createRecord(memberShellAuth, RESERVED_COMMENTS_COLLECTION, {
          route: "/pricing",
          status: "open",
          anchor: {
            type: "text",
            exact: "Enterprise tier",
            prefix: "Upgrade to ",
            suffix: " today",
            selector: "h2",
          },
          body: "Should we update this price before launch?",
          author: { $actor: "caller" },
          resolvedBy: null,
          resolvedAt: null,
        })) as unknown as RecordEnvelope;

        const reply1 = (await dbStub.createRecord(
          namedAgentAuth,
          `${RESERVED_COMMENTS_COLLECTION}/${thread1.id}/replies`,
          {
            body: "Checked the spreadsheet—confirmed $49/mo.",
            author: { $actor: "caller" },
          },
        )) as unknown as RecordEnvelope;

        const reply2 = (await dbStub.createRecord(
          memberShellAuth,
          `${RESERVED_COMMENTS_COLLECTION}/${thread1.id}/replies`,
          {
            body: "Spam link to remove",
            author: { $actor: "caller" },
          },
        )) as unknown as RecordEnvelope;

        await dbStub.createRecord(
          ownerShellAuth,
          `${RESERVED_COMMENTS_COLLECTION}/${thread1.id}/reactions`,
          { emojis: ["👍", "🔥"] },
          { id: ownerUid },
        );
        await dbStub.createRecord(
          memberShellAuth,
          `${RESERVED_COMMENTS_COLLECTION}/${thread1.id}/reactions`,
          { emojis: ["👍"] },
          { id: memberUid },
        );
        await dbStub.createRecord(
          ownerShellAuth,
          `${RESERVED_COMMENTS_COLLECTION}/${thread1.id}/replies/${reply2.id}/reactions`,
          { emojis: ["👀"] },
          { id: ownerUid },
        );

        const thread2 = (await dbStub.createRecord(ownerShellAuth, RESERVED_COMMENTS_COLLECTION, {
          route: "/index.html",
          status: "resolved",
          anchor: {
            type: "point",
            selector: "button.cta",
            xRatio: 0.5,
            yRatio: 0.5,
            tagName: "button",
            label: "Primary CTA",
          },
          body: "Fixed button contrast in light mode.",
          author: { $actor: "caller" },
          resolvedBy: { $actor: "caller" },
          resolvedAt: { $serverTimestamp: true },
        })) as unknown as RecordEnvelope;
        expect(thread2.data.route).toBe("/");

        // 1. Unauthenticated requests return 401 UNAUTHENTICATED
        const unauthGet = await SELF.fetch(commentsUrl, { headers: { Origin: APP_ORIGIN } });
        expect(unauthGet.status).toBe(401);
        expect(await unauthGet.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });

        const unauthPatch = await SELF.fetch(`${commentsUrl}/${encodeURIComponent(thread1.id)}`, {
          method: "PATCH",
          headers: { Origin: APP_ORIGIN, "Content-Type": "application/json" },
          body: JSON.stringify({ status: "resolved" }),
        });
        expect(unauthPatch.status).toBe(401);
        expect(await unauthPatch.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });

        // 2. Non-owner member and guest receive 403 FORBIDDEN_SCOPE for GET, PATCH, DELETE
        for (const cookie of [memberCookie, guestCookie]) {
          const forbiddenGet = await SELF.fetch(commentsUrl, { headers: sameOriginHeaders(cookie) });
          expect(forbiddenGet.status).toBe(403);
          expect(await forbiddenGet.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

          const forbiddenPatch = await SELF.fetch(`${commentsUrl}/${encodeURIComponent(thread1.id)}`, {
            method: "PATCH",
            headers: sameOriginHeaders(cookie, true),
            body: JSON.stringify({ status: "resolved" }),
          });
          expect(forbiddenPatch.status).toBe(403);
          expect(await forbiddenPatch.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });

          const forbiddenDelete = await SELF.fetch(`${commentsUrl}/${encodeURIComponent(thread1.id)}`, {
            method: "DELETE",
            headers: sameOriginHeaders(cookie),
          });
          expect(forbiddenDelete.status).toBe(403);
          expect(await forbiddenDelete.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
        }

        // 3. Owner GET returns grouped threads, replies, reactions, anchors, live URLs, and counts
        const listRes = await SELF.fetch(commentsUrl, { headers: sameOriginHeaders(ownerCookie) });
        expect(listRes.status).toBe(200);
        expect(listRes.headers.get("Cache-Control")).toBe("no-store");
        const listed = (await listRes.json()) as ConsoleDatabaseCommentsResponse;
        expect(listed).toMatchObject({
          databaseId: dbMeta.id,
          databaseName: "Comments Moderation DB",
          openCount: 1,
          resolvedCount: 1,
          totalCount: 2,
        });

        const t1 = listed.threads.find((t) => t.id === thread1.id);
        expect(t1).toBeDefined();
        expect(t1).toMatchObject({
          route: "/pricing",
          status: "open",
          body: "Should we update this price before launch?",
          anchor: { type: "text", quote: "Enterprise tier", selector: "h2" },
          author: { id: memberUid, name: "Maya Member", isAgent: false },
          replyCount: 2,
        });
        expect(t1!.liveUrl).toContain("/pricing");
        expect(t1!.reactions).toEqual([
          { emoji: "👍", count: 2, users: expect.arrayContaining([ownerUid, memberUid]) },
          { emoji: "🔥", count: 1, users: [ownerUid] },
        ]);
        expect(t1!.replies.map((r) => r.id)).toEqual([reply1.id, reply2.id]);
        expect(t1!.replies[0]!.author).toMatchObject({
          name: "Triage Bot",
          isAgent: true,
          agentName: "Triage Bot",
        });
        expect(t1!.replies[1]!.reactions).toEqual([{ emoji: "👀", count: 1, users: [ownerUid] }]);

        const t2 = listed.threads.find((t) => t.id === thread2.id);
        expect(t2).toMatchObject({
          route: "/",
          status: "resolved",
          anchor: { type: "point", label: "Primary CTA", selector: "button.cta" },
        });
        expect(t2!.resolvedBy?.id).toBe(ownerUid);
        expect(t2!.resolvedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
        expect(Number.isNaN(Date.parse(t2!.resolvedAt!))).toBe(false);

        // 3b. Unsupported HTTP methods return 405 METHOD_NOT_ALLOWED with Allow and Cache-Control: no-store
        const badListMethod = await SELF.fetch(commentsUrl, {
          method: "PUT",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({}),
        });
        expect(badListMethod.status).toBe(405);
        expect(badListMethod.headers.get("Allow")).toBe("GET, POST");
        expect(badListMethod.headers.get("Cache-Control")).toBe("no-store");
        expect(await badListMethod.json()).toMatchObject({ error: { code: "METHOD_NOT_ALLOWED" } });

        const badThreadMethod = await SELF.fetch(`${commentsUrl}/${encodeURIComponent(thread1.id)}`, {
          method: "GET",
          headers: sameOriginHeaders(ownerCookie),
        });
        expect(badThreadMethod.status).toBe(405);
        expect(badThreadMethod.headers.get("Allow")).toBe("PATCH, DELETE");
        expect(badThreadMethod.headers.get("Cache-Control")).toBe("no-store");
        expect(await badThreadMethod.json()).toMatchObject({ error: { code: "METHOD_NOT_ALLOWED" } });

        const badReplyMethod = await SELF.fetch(
          `${commentsUrl}/${encodeURIComponent(thread1.id)}/replies/${encodeURIComponent(reply2.id)}`,
          { method: "PATCH", headers: sameOriginHeaders(ownerCookie, true), body: JSON.stringify({}) },
        );
        expect(badReplyMethod.status).toBe(405);
        expect(badReplyMethod.headers.get("Allow")).toBe("DELETE");
        expect(badReplyMethod.headers.get("Cache-Control")).toBe("no-store");
        expect(await badReplyMethod.json()).toMatchObject({ error: { code: "METHOD_NOT_ALLOWED" } });

        // 4. PATCH validates status and supports resolve -> reopen (including org admin acting as owner)
        const badPatch = await SELF.fetch(`${commentsUrl}/${encodeURIComponent(thread1.id)}`, {
          method: "PATCH",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ status: "archived" }),
        });
        expect(badPatch.status).toBe(400);
        expect(await badPatch.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });

        const resolveRes = await SELF.fetch(`${commentsUrl}/${encodeURIComponent(thread1.id)}`, {
          method: "PATCH",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ status: "resolved" }),
        });
        expect(resolveRes.status).toBe(200);
        expect(resolveRes.headers.get("Cache-Control")).toBe("no-store");
        const resolvedPatch = (await resolveRes.json()) as {
          id: string;
          status: string;
          resolvedBy: { id: string } | null;
          resolvedAt: string | null;
        };
        expect(resolvedPatch.id).toBe(thread1.id);
        expect(resolvedPatch.status).toBe("resolved");
        expect(resolvedPatch.resolvedBy?.id).toBe(ownerUid);
        expect(resolvedPatch.resolvedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
        expect(Number.isNaN(Date.parse(resolvedPatch.resolvedAt!))).toBe(false);

        const reopenRes = await SELF.fetch(`${commentsUrl}/${encodeURIComponent(thread1.id)}`, {
          method: "PATCH",
          headers: sameOriginHeaders(adminCookie, true),
          body: JSON.stringify({ status: "open" }),
        });
        expect(reopenRes.status).toBe(200);
        expect(await reopenRes.json()).toMatchObject({
          id: thread1.id,
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
        });

        // 5. DELETE single reply removes reply AND its child reactions cleanly
        const delReplyRes = await SELF.fetch(
          `${commentsUrl}/${encodeURIComponent(thread1.id)}/replies/${encodeURIComponent(reply2.id)}`,
          { method: "DELETE", headers: sameOriginHeaders(ownerCookie) },
        );
        expect(delReplyRes.status).toBe(200);
        expect(delReplyRes.headers.get("Cache-Control")).toBe("no-store");
        expect(await delReplyRes.json()).toMatchObject({
          deleted: true,
          threadId: thread1.id,
          id: reply2.id,
          deletedCount: 2,
        });

        const replySubtreeAfter = (await dbStub.queryRecords(ownerShellAuth, {
          collection: `${RESERVED_COMMENTS_COLLECTION}/${thread1.id}/replies/${reply2.id}`,
          collectionGroup: false,
          recursive: true,
          explain: false,
          limit: 50,
        })) as unknown as QueryResponse;
        expect(replySubtreeAfter.records).toHaveLength(0);

        // 6. DELETE thread cascades and leaves zero orphaned replies or reactions
        const delThreadRes = await SELF.fetch(`${commentsUrl}/${encodeURIComponent(thread1.id)}`, {
          method: "DELETE",
          headers: sameOriginHeaders(ownerCookie),
        });
        expect(delThreadRes.status).toBe(200);
        expect(delThreadRes.headers.get("Cache-Control")).toBe("no-store");
        const delThreadPayload = (await delThreadRes.json()) as {
          deleted: boolean;
          id: string;
          deletedCount: number;
        };
        expect(delThreadPayload).toMatchObject({ deleted: true, id: thread1.id });
        // Thread root + 1 remaining reply + 2 thread reactions = 4 docs deleted
        expect(delThreadPayload.deletedCount).toBe(4);

        const threadSubtreeAfter = (await dbStub.queryRecords(ownerShellAuth, {
          collection: `${RESERVED_COMMENTS_COLLECTION}/${thread1.id}`,
          collectionGroup: false,
          recursive: true,
          explain: false,
          limit: 50,
        })) as unknown as QueryResponse;
        expect(threadSubtreeAfter.records).toHaveLength(0);

        // Deleting again returns 404 NOT_FOUND
        const delMissingRes = await SELF.fetch(`${commentsUrl}/${encodeURIComponent(thread1.id)}`, {
          method: "DELETE",
          headers: sameOriginHeaders(ownerCookie),
        });
        expect(delMissingRes.status).toBe(404);
        expect(await delMissingRes.json()).toMatchObject({ error: { code: "NOT_FOUND" } });

        // Final GET shows only thread2 remaining
        const afterListRes = await SELF.fetch(commentsUrl, { headers: sameOriginHeaders(ownerCookie) });
        expect(afterListRes.status).toBe(200);
        const afterListed = (await afterListRes.json()) as ConsoleDatabaseCommentsResponse;
        expect(afterListed).toMatchObject({ openCount: 0, resolvedCount: 1, totalCount: 1 });
        expect(afterListed.threads.map((t) => t.id)).toEqual([thread2.id]);
      } finally {
        restore();
      }
    },
  );

  it(
    "supports POST /api/console/databases/:id/comments/:threadId/replies with owner authz, validation, @mentions, and persistence",
    { timeout: 30_000 },
    async () => {
      fakeBouncer.reset();
      const restore = fakeBouncer.install();
      try {
        const {
          adminCookie,
          ownerCookie,
          memberCookie,
          guestCookie,
          ownerUid,
          memberUid,
          dbMeta,
        } = await setupConsoleUsers("org_console_comments_reply", "sub_ccreply");

        const commentsUrl = `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/comments`;
        const dbStub = env.DATABASE_DO.getByName(doNames.database(dbMeta.orgId, dbMeta.id));

        const ownerShellAuth: AuthContext = {
          orgId: dbMeta.orgId,
          principalType: "user",
          uid: ownerUid,
          issuer: BOUNCER_ISSUER,
          member: { id: `mem_${dbMeta.orgId}:${ownerUid}`, roles: ["member"], dbGrants: ["*"] },
          dbRoles: ["owner"],
          agent: null,
          session: null,
          claims: { name: "Owen Owner" },
          scopes: ["*"],
          surface: "comments",
        };
        const memberShellAuth: AuthContext = {
          orgId: dbMeta.orgId,
          principalType: "user",
          uid: memberUid,
          issuer: BOUNCER_ISSUER,
          member: { id: `mem_${dbMeta.orgId}:${memberUid}`, roles: ["member"], dbGrants: ["*"] },
          dbRoles: [],
          agent: null,
          session: null,
          claims: { name: "Maya Member" },
          scopes: ["*"],
          surface: "comments",
        };

        await dbStub.createRecord(ownerShellAuth, "flamingo:pages", {
          route: "/pricing",
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><html><body><h1>Pricing</h1></body></html>",
        });

        const thread = (await dbStub.createRecord(memberShellAuth, RESERVED_COMMENTS_COLLECTION, {
          route: "/pricing",
          status: "open",
          anchor: { type: "page" },
          body: "Can we clarify enterprise seats?",
          author: { $actor: "caller" },
          resolvedBy: null,
          resolvedAt: null,
        })) as unknown as RecordEnvelope;

        const repliesUrl = `${commentsUrl}/${encodeURIComponent(thread.id)}/replies`;

        // 1. 401 unauthenticated
        const unauthRes = await SELF.fetch(repliesUrl, {
          method: "POST",
          headers: { Origin: APP_ORIGIN, "Content-Type": "application/json" },
          body: JSON.stringify({ body: "Hello" }),
        });
        expect(unauthRes.status).toBe(401);
        expect(unauthRes.headers.get("Cache-Control")).toBe("no-store");
        expect(await unauthRes.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });

        // 2. 403 non-owner member and guest
        for (const cookie of [memberCookie, guestCookie]) {
          const forbiddenRes = await SELF.fetch(repliesUrl, {
            method: "POST",
            headers: sameOriginHeaders(cookie, true),
            body: JSON.stringify({ body: "Unauthorized reply" }),
          });
          expect(forbiddenRes.status).toBe(403);
          expect(forbiddenRes.headers.get("Cache-Control")).toBe("no-store");
          expect(await forbiddenRes.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
        }

        // 3. 405 METHOD_NOT_ALLOWED on GET /replies with Allow: POST
        const badMethodRes = await SELF.fetch(repliesUrl, {
          method: "GET",
          headers: sameOriginHeaders(ownerCookie),
        });
        expect(badMethodRes.status).toBe(405);
        expect(badMethodRes.headers.get("Allow")).toBe("POST");
        expect(badMethodRes.headers.get("Cache-Control")).toBe("no-store");
        expect(await badMethodRes.json()).toMatchObject({ error: { code: "METHOD_NOT_ALLOWED" } });

        // 4. 404 NOT_FOUND on nonexistent parent thread
        const missingThreadRes = await SELF.fetch(`${commentsUrl}/rec_does_not_exist/replies`, {
          method: "POST",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ body: "Reply to ghost thread" }),
        });
        expect(missingThreadRes.status).toBe(404);
        expect(missingThreadRes.headers.get("Cache-Control")).toBe("no-store");
        expect(await missingThreadRes.json()).toMatchObject({ error: { code: "NOT_FOUND" } });

        // 5. 400 INVALID_QUERY on empty, whitespace-only, invalid JSON, oversized body, and unsafe threadId
        for (const badInit of [
          { body: JSON.stringify({ body: "" }) },
          { body: JSON.stringify({ body: "   \n\t  " }) },
          { body: JSON.stringify({ body: "x".repeat(10_001) }) },
          { body: "{not-json" },
        ]) {
          const badBodyRes = await SELF.fetch(repliesUrl, {
            method: "POST",
            headers: sameOriginHeaders(ownerCookie, true),
            body: badInit.body,
          });
          expect(badBodyRes.status).toBe(400);
          expect(badBodyRes.headers.get("Cache-Control")).toBe("no-store");
          expect(await badBodyRes.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });
        }

        const unsafeThreadRes = await SELF.fetch(`${commentsUrl}/${encodeURIComponent("bad id")}/replies`, {
          method: "POST",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ body: "Safe body" }),
        });
        expect(unsafeThreadRes.status).toBe(400);
        expect(await unsafeThreadRes.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });

        // 6. 201 owner reply stamps verified owner identity, extracts @mentions, and persists in GET /comments
        const createRes = await SELF.fetch(repliesUrl, {
          method: "POST",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ body: "  Updated the pricing table, cc @maya-member!  " }),
        });
        expect(createRes.status).toBe(201);
        expect(createRes.headers.get("Cache-Control")).toBe("no-store");
        const createdReply = (await createRes.json()) as ConsoleCommentReply;
        expect(createdReply).toMatchObject({
          threadId: thread.id,
          body: "Updated the pricing table, cc @maya-member!",
          author: {
            id: ownerUid,
            name: "Owen Owner",
            isAgent: false,
            isOwner: true,
          },
          reactions: [],
        });
        expect(createdReply.id).toBeTruthy();
        expect(createdReply.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
        expect(Number.isNaN(Date.parse(createdReply.createdAt))).toBe(false);

        // Verify stored record has extracted mentions
        const storedReply = (await dbStub.getRecord(
          ownerShellAuth,
          `${RESERVED_COMMENTS_COLLECTION}/${thread.id}/replies/${createdReply.id}`,
        )) as unknown as RecordEnvelope | null;
        expect(storedReply).not.toBeNull();
        expect(storedReply!.data.mentions).toEqual(["maya-member"]);

        // Org admin acting as owner can also reply
        const adminReplyRes = await SELF.fetch(repliesUrl, {
          method: "POST",
          headers: sameOriginHeaders(adminCookie, true),
          body: JSON.stringify({ body: "Confirmed from admin side." }),
        });
        expect(adminReplyRes.status).toBe(201);
        const adminReply = (await adminReplyRes.json()) as ConsoleCommentReply;
        expect(adminReply.author).toMatchObject({ name: "Ada Admin", isAgent: false, isOwner: true });

        // Subsequent GET /api/console/databases/:id/comments includes both replies in order
        const listRes = await SELF.fetch(commentsUrl, { headers: sameOriginHeaders(ownerCookie) });
        expect(listRes.status).toBe(200);
        const listed = (await listRes.json()) as ConsoleDatabaseCommentsResponse;
        const listedThread = listed.threads.find((t) => t.id === thread.id);
        expect(listedThread).toBeDefined();
        expect(listedThread!.replyCount).toBe(2);
        expect(listedThread!.replies.map((r) => r.id)).toEqual([createdReply.id, adminReply.id]);
        expect(listedThread!.replies[0]).toMatchObject({
          id: createdReply.id,
          threadId: thread.id,
          body: "Updated the pricing table, cc @maya-member!",
          author: { id: ownerUid, name: "Owen Owner", isOwner: true },
        });
      } finally {
        restore();
      }
    },
  );

  it(
    "supports POST /api/console/databases/:id/comments and tracks exact openCommentCount in db.inspectOverview",
    { timeout: 30_000 },
    async () => {
      fakeBouncer.reset();
      const restore = fakeBouncer.install();
      try {
        const {
          adminCookie,
          ownerCookie,
          memberCookie,
          guestCookie,
          ownerUid,
          dbMeta,
        } = await setupConsoleUsers("org_console_comments_create", "sub_cccreate");

        const commentsUrl = `${APP_ORIGIN}/api/console/databases/${encodeURIComponent(dbMeta.id)}/comments`;
        const dbStub = env.DATABASE_DO.getByName(doNames.database(dbMeta.orgId, dbMeta.id));

        const ownerAuth: AuthContext = {
          orgId: dbMeta.orgId,
          principalType: "user",
          uid: ownerUid,
          issuer: BOUNCER_ISSUER,
          member: { id: `mem_${dbMeta.orgId}:${ownerUid}`, roles: ["member"], dbGrants: ["*"] },
          dbRoles: ["owner"],
          agent: null,
          session: null,
          claims: { name: "Owen Owner" },
          scopes: ["*"],
          surface: "comments",
        };

        await dbStub.createRecord(ownerAuth, "flamingo:pages", {
          route: "/",
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><html><body><h1>Home</h1></body></html>",
        });
        await dbStub.createRecord(ownerAuth, "flamingo:pages", {
          route: "/pricing",
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><html><body><h1>Pricing</h1></body></html>",
        });

        // Initially openCommentCount is 0
        const initialOverview = (await dbStub.inspectOverview(ownerAuth)) as unknown as DatabaseInspectorOverview;
        expect(initialOverview.openCommentCount).toBe(0);

        // 1. 401 unauthenticated
        const unauthRes = await SELF.fetch(commentsUrl, {
          method: "POST",
          headers: { Origin: APP_ORIGIN, "Content-Type": "application/json" },
          body: JSON.stringify({ body: "Unauthenticated thread" }),
        });
        expect(unauthRes.status).toBe(401);
        expect(unauthRes.headers.get("Cache-Control")).toBe("no-store");
        expect(await unauthRes.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });

        // 2. 403 non-owner member and guest (authorized before body validation)
        for (const cookie of [memberCookie, guestCookie]) {
          const forbiddenRes = await SELF.fetch(commentsUrl, {
            method: "POST",
            headers: sameOriginHeaders(cookie, true),
            body: "{bad-json",
          });
          expect(forbiddenRes.status).toBe(403);
          expect(forbiddenRes.headers.get("Cache-Control")).toBe("no-store");
          expect(await forbiddenRes.json()).toMatchObject({ error: { code: "FORBIDDEN_SCOPE" } });
        }

        // 3. 405 METHOD_NOT_ALLOWED on PUT /comments with Allow: GET, POST
        const putRes = await SELF.fetch(commentsUrl, {
          method: "PUT",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ body: "Wrong method" }),
        });
        expect(putRes.status).toBe(405);
        expect(putRes.headers.get("Allow")).toBe("GET, POST");
        expect(putRes.headers.get("Cache-Control")).toBe("no-store");
        expect(await putRes.json()).toMatchObject({ error: { code: "METHOD_NOT_ALLOWED" } });

        // 4. 400 INVALID_QUERY on malformed/non-object JSON (distinct from missing/empty body)
        for (const badJson of ["{not-json", "[]", "null", '"just-a-string"']) {
          const badJsonRes = await SELF.fetch(commentsUrl, {
            method: "POST",
            headers: sameOriginHeaders(ownerCookie, true),
            body: badJson,
          });
          expect(badJsonRes.status).toBe(400);
          expect(badJsonRes.headers.get("Cache-Control")).toBe("no-store");
          expect(await badJsonRes.json()).toMatchObject({
            error: { code: "INVALID_QUERY", message: expect.stringContaining("JSON object") },
          });
        }

        // 4b. 400 INVALID_QUERY on bad routes, empty/oversized body, and oversized/non-string quote
        for (const badBody of [
          JSON.stringify({ route: "/../secret", body: "Traversal" }),
          JSON.stringify({ route: "/pricing//extra", body: "Double slash" }),
          JSON.stringify({ route: "/pricing?foo=1", body: "Query string" }),
          JSON.stringify({ route: 123, body: "Non-string route" }),
          JSON.stringify({ body: "" }),
          JSON.stringify({ body: "   \n\t  " }),
          JSON.stringify({ body: "a".repeat(10_001) }),
          JSON.stringify({ body: "Valid body", quote: "q".repeat(2_001) }),
          JSON.stringify({ body: "Valid body", quote: 42 }),
        ]) {
          const badRes = await SELF.fetch(commentsUrl, {
            method: "POST",
            headers: sameOriginHeaders(ownerCookie, true),
            body: badBody,
          });
          expect(badRes.status).toBe(400);
          expect(badRes.headers.get("Cache-Control")).toBe("no-store");
          expect(await badRes.json()).toMatchObject({ error: { code: "INVALID_QUERY" } });
        }

        // 5. 201 Created with normalized route, text anchor quote, server-stamped owner author, and @mentions
        const quotedRes = await SELF.fetch(commentsUrl, {
          method: "POST",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({
            route: "pricing/",
            quote: "  Enterprise plan  ",
            body: "  Should we highlight annual savings here, @maya-member?  ",
          }),
        });
        expect(quotedRes.status).toBe(201);
        expect(quotedRes.headers.get("Cache-Control")).toBe("no-store");
        const quotedThread = (await quotedRes.json()) as ConsoleCommentThread;
        expect(quotedThread).toMatchObject({
          route: "/pricing",
          status: "open",
          body: "Should we highlight annual savings here, @maya-member?",
          anchor: { type: "text", quote: "Enterprise plan", label: null, selector: null },
          author: { id: ownerUid, name: "Owen Owner", isAgent: false, isOwner: true },
          resolvedBy: null,
          resolvedAt: null,
          replyCount: 0,
          replies: [],
          reactions: [],
        });
        expect(quotedThread.id).toBeTruthy();
        expect(quotedThread.liveUrl).toContain("/pricing");

        const storedQuoted = (await dbStub.getRecord(
          ownerAuth,
          `${RESERVED_COMMENTS_COLLECTION}/${quotedThread.id}`,
        )) as unknown as RecordEnvelope | null;
        expect(storedQuoted).not.toBeNull();
        expect(storedQuoted!.data.mentions).toEqual(["maya-member"]);

        // 6. 201 Created with omitted route (defaults to "/") and omitted quote (page anchor)
        const pageRes = await SELF.fetch(commentsUrl, {
          method: "POST",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ body: "General homepage polish thread" }),
        });
        expect(pageRes.status).toBe(201);
        expect(pageRes.headers.get("Cache-Control")).toBe("no-store");
        const pageThread = (await pageRes.json()) as ConsoleCommentThread;
        expect(pageThread).toMatchObject({
          route: "/",
          status: "open",
          body: "General homepage polish thread",
          anchor: { type: "page", quote: null, label: null, selector: null },
          author: { id: ownerUid, name: "Owen Owner", isAgent: false, isOwner: true },
          replyCount: 0,
          replies: [],
          reactions: [],
        });
        expect(pageThread.liveUrl).toBeTruthy();

        // Org admin acting as owner can also start a thread
        const adminRes = await SELF.fetch(commentsUrl, {
          method: "POST",
          headers: sameOriginHeaders(adminCookie, true),
          body: JSON.stringify({ route: "/index.html", body: "Admin-started thread" }),
        });
        expect(adminRes.status).toBe(201);
        const adminThread = (await adminRes.json()) as ConsoleCommentThread;
        expect(adminThread).toMatchObject({
          route: "/",
          status: "open",
          anchor: { type: "page", quote: null, label: null, selector: null },
          author: { name: "Ada Admin", isAgent: false, isOwner: true },
        });

        // Add a reply and reaction to confirm subcollection docs do NOT inflate openCommentCount
        await SELF.fetch(`${commentsUrl}/${encodeURIComponent(quotedThread.id)}/replies`, {
          method: "POST",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ body: "Follow-up reply" }),
        });
        await dbStub.createRecord(
          ownerAuth,
          `${RESERVED_COMMENTS_COLLECTION}/${quotedThread.id}/reactions`,
          { emojis: ["👍"] },
          { id: ownerUid },
        );

        const afterCreateOverview = (await dbStub.inspectOverview(ownerAuth)) as unknown as DatabaseInspectorOverview;
        expect(afterCreateOverview.openCommentCount).toBe(3);

        // Resolving one thread decrements openCommentCount from 3 to 2
        const resolveRes = await SELF.fetch(`${commentsUrl}/${encodeURIComponent(quotedThread.id)}`, {
          method: "PATCH",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ status: "resolved" }),
        });
        expect(resolveRes.status).toBe(200);
        const afterResolveOverview = (await dbStub.inspectOverview(ownerAuth)) as unknown as DatabaseInspectorOverview;
        expect(afterResolveOverview.openCommentCount).toBe(2);

        // Reopening restores openCommentCount to 3
        const reopenRes = await SELF.fetch(`${commentsUrl}/${encodeURIComponent(quotedThread.id)}`, {
          method: "PATCH",
          headers: sameOriginHeaders(ownerCookie, true),
          body: JSON.stringify({ status: "open" }),
        });
        expect(reopenRes.status).toBe(200);
        const afterReopenOverview = (await dbStub.inspectOverview(ownerAuth)) as unknown as DatabaseInspectorOverview;
        expect(afterReopenOverview.openCommentCount).toBe(3);

        // Deleting an open thread decrements openCommentCount to 2
        const deleteRes = await SELF.fetch(`${commentsUrl}/${encodeURIComponent(pageThread.id)}`, {
          method: "DELETE",
          headers: sameOriginHeaders(ownerCookie),
        });
        expect(deleteRes.status).toBe(200);
        const afterDeleteOverview = (await dbStub.inspectOverview(ownerAuth)) as unknown as DatabaseInspectorOverview;
        expect(afterDeleteOverview.openCommentCount).toBe(2);
      } finally {
        restore();
      }
    },
  );
});
