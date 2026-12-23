import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "./env.ts";
import { createId, doNames, type AuditActor, type AuthContext } from "@flamingo/protocol";
import type { ScheduledTasks } from "../src/dos/scheduled-tasks.ts";

/** Shared org, database, alarm, and storage helpers for Durable Object tests. */

export const ORIGIN = "https://flamingo.test";
export const SECRET = "Bearer ghp_customer_secret_1234";

export const SYSTEM_ACTOR: AuditActor = { id: null, type: "system", source: "system" };

export async function setupOrg(label: string) {
  const orgId = createId("org");
  const ownerId = createId("user");
  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({ orgId, name: `Test ${label}` });
  await env.MEMBER_DO.getByName(doNames.member(orgId, ownerId)).upsertMember({
    orgId,
    principalId: ownerId,
    principalType: "user",
    roles: ["member"],
    siteGrants: ["*"],
  });
  const owner: AuthContext = {
    orgId,
    principalType: "user",
    uid: ownerId,
    issuer: null,
    member: { id: `mem_${orgId}:${ownerId}`, roles: ["member"], siteGrants: ["*"] },
    siteRoles: [],
    agent: null,
    session: null,
    claims: {},
    scopes: ["*"],
  };

  // An organization admin agent calling the commands over /mcp.
  const admin = await orgStub.registerAgent({
    name: "security-bot",
    kind: "runtime",
    roles: ["admin"],
    scopes: ["org:read", "org:manage", "site:manage", "data:read", "data:write", "assets:write"],
  });
  const tokenRes = await SELF.fetch(`${ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "client_credentials", org_id: orgId, client_id: admin.clientId, client_secret: admin.clientSecret }),
  });
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  let rpcId = 0;
  const mcp = async <T = unknown>(name: string, args: Record<string, unknown> = {}) => {
    const res = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    });
    const text = await res.text();
    const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
    const result = (JSON.parse(json) as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
    const content = result.content[0]!.text;
    return { isError: result.isError === true, body: (content.startsWith("{") ? JSON.parse(content) : content) as T };
  };

  /** A new database whose alarm the test drives ({@link holdAlarms}): its tasks run only when the test runs them. */
  const createDatabase = async (name: string) => {
    const meta = await orgStub.createDatabase({ name, ownerId });
    const dbStub = env.DATABASE_DO.getByName(doNames.site(orgId, meta.id));
    await holdAlarms(dbStub);
    return { databaseId: meta.id, dbStub };
  };
  return { orgId, ownerId, owner, orgStub, mcp, createDatabase, accessToken: access_token as string };
}

export type OrgStub = DurableObjectStub<import("../src/dos/org-do.ts").OrgDO>;
export type DbStub = DurableObjectStub<import("../src/dos/database-do.ts").DatabaseDO>;

export async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err) {
    const text = (err as Error).message;
    return JSON.parse(text.slice(text.indexOf("{"))).error as { code: string; retryable: boolean; details: Record<string, unknown> };
  }
  throw new Error("expected a rejection");
}

/**
 * Take a database's alarm away from the runtime (it would otherwise run tasks set for "now" on its
 * own, at a moment the test does not control). Its tasks then run only when the test runs them
 * ({@link runAlarm}, {@link drainAlarms}). Holds until the object is constructed again.
 */
export function holdAlarms(stub: DurableObjectStub) {
  return runInDurableObject(stub, (instance) => (instance as unknown as { tasks: ScheduledTasks }).tasks.hold());
}

/** Run a database's alarm handler once, with its alarm held (see {@link holdAlarms}). */
export async function runAlarm(stub: DurableObjectStub) {
  await holdAlarms(stub);
  await runInDurableObject(stub, (instance) => (instance as unknown as { alarm(): Promise<void> }).alarm());
}

/** A database's scheduled tasks due now. */
export function dueTasks(stub: DurableObjectStub) {
  return runInDurableObject(stub, (_i, state) =>
    state.storage.sql
      .exec<{ kind: string }>("SELECT kind FROM _scheduled_tasks WHERE run_at <= ? ORDER BY kind", Date.now())
      .toArray()
      .map((t) => t.kind),
  );
}

/** Run a database's alarm until none of its scheduled tasks is due. */
export async function drainAlarms(stub: DurableObjectStub) {
  await holdAlarms(stub);
  while ((await dueTasks(stub)).length > 0) await runAlarm(stub);
}

/** Make every scheduled task of a database due now (time-travel past retry delays), then run them. */
export async function runScheduledTasksNow(stub: DurableObjectStub) {
  await holdAlarms(stub);
  await runInDurableObject(stub, (_i, state) => state.storage.sql.exec("UPDATE _scheduled_tasks SET run_at = 0"));
  await drainAlarms(stub);
}

/** Replace `object[key]` until the returned function puts back what was there. */
function replaceProperty<T extends object, K extends keyof T>(object: T, key: K, value: T[K]): () => void {
  const own = Object.getOwnPropertyDescriptor(object, key);
  Object.defineProperty(object, key, { value, configurable: true, writable: true });
  return () => {
    if (own) Object.defineProperty(object, key, own);
    else delete object[key];
  };
}

/**
 * Construct the DO class `instance` belongs to again over `state` (as a deploy does), and wait
 * for its setup (`blockConcurrencyWhile` in its constructor, which would otherwise run once the
 * current call is over). The new object cannot arm the alarm: the test keeps running it ({@link holdAlarms}).
 */
export async function constructAgain(instance: object, state: DurableObjectState): Promise<void> {
  let setup: Promise<unknown> = Promise.resolve();
  const restore = [
    replaceProperty(state, "blockConcurrencyWhile", (<T>(callback: () => Promise<T>) => (setup = callback()) as Promise<T>) as DurableObjectState["blockConcurrencyWhile"]),
    replaceProperty(state.storage, "setAlarm", (async () => undefined) as DurableObjectStorage["setAlarm"]),
  ];
  try {
    const DurableObjectClass = instance.constructor as new (state: DurableObjectState, env: unknown) => object;
    new DurableObjectClass(state, env);
    await setup;
  } finally {
    for (const undo of restore) undo();
  }
}

/** Construct the DO class again over its storage (as a deploy does), after rewriting it. */
export function restartFromStorage(stub: DurableObjectStub, rewrite: (sql: SqlStorage, instance: object) => void | Promise<void>) {
  return runInDurableObject(stub, async (instance: object, state) => {
    await rewrite(state.storage.sql, instance);
    await constructAgain(instance, state);
  });
}

/** The SQL a database runs while `run` does (e.g. what a refused query never gets to read). */
export async function statementsDuring(stub: DurableObjectStub, run: () => Promise<unknown>): Promise<string[]> {
  const statements: string[] = [];
  let restore = () => {};
  await runInDurableObject(stub, (_instance, state) => {
    const storage = state.storage.sql;
    const exec = storage.exec;
    storage.exec = ((statement: string, ...bindings: unknown[]) => {
      statements.push(statement);
      return exec.call(storage, statement, ...bindings);
    }) as typeof storage.exec;
    restore = () => {
      storage.exec = exec;
    };
  });
  try {
    await run();
  } finally {
    await runInDurableObject(stub, () => restore());
  }
  return statements;
}
