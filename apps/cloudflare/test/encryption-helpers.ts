import { runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "./env.ts";
import { afterEach, beforeEach, expect } from "vitest";
import { createId, doNames, type AuditActor, type AuthContext, type OrgEncryptionConfig } from "@flamingo/protocol";
import type { DatabaseKeyring } from "../src/dos/database-keyring.ts";
import type { ScheduledTasks } from "../src/dos/scheduled-tasks.ts";
import { fakeAws } from "./fake-aws.ts";

/** Organizations, customer keys and databases for the encryption tests. */

export const ORIGIN = "https://flamingo.test";
export const ISSUER = ORIGIN;
export const SECRET = "Bearer ghp_customer_secret_1234";

export const SYSTEM_ACTOR: AuditActor = { id: null, type: "system", source: "system" };

/**
 * Run `between` once in a database, after its organization has wrapped a new data key for it and
 * before the database stores it (by standing in for the database's organization binding).
 * `between` gets the organization's stub as the database reaches it (stubs are per context).
 */
export function interceptDataKeys(dbStub: DurableObjectStub, between: (org: OrgStub) => Promise<void>) {
  return runInDurableObject(dbStub, (instance: object) => {
    const target = instance as { env: typeof env };
    const real = target.env;
    let pending = true;
    target.env = {
      ...real,
      ORG_DO: {
        getByName: (name: string) => {
          const org = real.ORG_DO.getByName(name);
          return new Proxy(org, {
            get: (stub, prop) =>
              prop === "generateDataKey"
                ? async (input: { databaseId: string; keyId: string }) => {
                    const generated = await stub.generateDataKey(input);
                    if (pending) {
                      pending = false;
                      await between(org);
                    }
                    return generated;
                  }
                : Reflect.get(stub, prop),
          });
        },
      } as unknown as typeof real.ORG_DO,
    };
  });
}

/**
 * Record every call a database makes to its organization from now on (by standing in for its
 * organization binding): each as `method(arguments as JSON)`.
 */
export async function recordOrgCalls(dbStub: DurableObjectStub): Promise<string[]> {
  const calls: string[] = [];
  await runInDurableObject(dbStub, (instance: object) => {
    const target = instance as { env: typeof env };
    const real = target.env;
    target.env = {
      ...real,
      ORG_DO: {
        getByName: (name: string) =>
          new Proxy(real.ORG_DO.getByName(name), {
            get: (stub, prop) => {
              const value = Reflect.get(stub, prop);
              if (typeof prop !== "string" || typeof value !== "function") return value;
              return (...args: unknown[]) => {
                calls.push(`${prop}(${JSON.stringify(args)})`);
                // An RPC stub's methods are proxies too: call it as a method, never through `.apply`.
                return (stub as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]!(...args);
              };
            },
          }),
      } as unknown as typeof real.ORG_DO,
    };
  });
  return calls;
}

/** Route AWS calls of the test file to the fake account (a fresh state per test). */
export function useFakeAws() {
  let restoreFetch: () => void = () => undefined;
  beforeEach(() => {
    restoreFetch = fakeAws.install();
    fakeAws.outage = false;
    fakeAws.calls.length = 0;
  });
  afterEach(() => restoreFetch());
}

/** A fresh KMS key and a role trusting `orgId`'s tokens, in the fake AWS account. */
export async function customerKey(orgId: string, region = "eu-west-1") {
  const keyArn = `arn:aws:kms:${region}:111122223333:key/${crypto.randomUUID()}`;
  const roleArn = `arn:aws:iam::111122223333:role/flamingo-${orgId}`;
  await fakeAws.addKey(keyArn);
  fakeAws.roles.set(roleArn, { issuer: ISSUER, subject: `org:${orgId}`, audience: "sts.amazonaws.com" });
  return { keyArn, roleArn };
}

export async function setupOrg(label: string) {
  const orgId = createId("org");
  const ownerId = createId("user");
  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({ orgId, name: `Encrypted ${label}` });
  await env.MEMBER_DO.getByName(doNames.member(orgId, ownerId)).upsertMember({
    orgId,
    principalId: ownerId,
    principalType: "user",
    roles: ["member"],
    dbGrants: ["*"],
  });
  const owner: AuthContext = {
    orgId,
    principalType: "user",
    uid: ownerId,
    issuer: null,
    member: { id: `mem_${orgId}:${ownerId}`, roles: ["member"], dbGrants: ["*"] },
    dbRoles: [],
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
    scopes: ["org:read", "org:manage", "db:manage", "data:read", "data:write", "assets:write"],
  });
  const tokenRes = await SELF.fetch(`${ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "client_credentials", org_id: orgId, client_id: admin.clientId, client_secret: admin.clientSecret }),
  });
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  let rpcId = 0;
  const mcp = async <T = OrgEncryptionConfig>(name: string, args: Record<string, unknown> = {}) => {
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
    // Results and failures are JSON (the canonical error envelope); anything else is kept as text.
    return { isError: result.isError === true, body: (content.startsWith("{") ? JSON.parse(content) : content) as T };
  };

  /** A new database whose alarm the test drives ({@link holdAlarms}): its tasks run only when the test runs them. */
  const createDatabase = async (name: string) => {
    const meta = await orgStub.createDatabase({ name, ownerId });
    const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, meta.id));
    await holdAlarms(dbStub);
    return { databaseId: meta.id, dbStub };
  };
  return { orgId, ownerId, owner, orgStub, mcp, createDatabase, accessToken: access_token as string };
}

/** An organization using a customer key from the start (its new databases encrypt their data). */
export async function encryptingOrg(label: string) {
  const org = await setupOrg(label);
  const { keyArn, roleArn } = await customerKey(org.orgId);
  expect((await org.mcp("org_manage", { action: "set_encryption", provider: "aws-kms", keyArn, roleArn })).isError).toBe(false);
  return { ...org, keyArn, roleArn };
}

/** Move a platform organization to a customer key and run the rewrap fan-out. */
export async function turnOnCustomerKey(org: Awaited<ReturnType<typeof setupOrg>>) {
  const { keyArn, roleArn } = await customerKey(org.orgId);
  expect((await org.mcp("org_manage", { action: "set_encryption", provider: "aws-kms", keyArn, roleArn })).isError).toBe(false);
  await runRewraps(org.orgStub);
  return { keyArn, roleArn };
}

export type OrgStub = DurableObjectStub<import("../src/dos/org-do.ts").OrgDO>;
export type DbStub = DurableObjectStub<import("../src/dos/database-do.ts").DatabaseDO>;

/** Install an outside API whose Authorization header is a `$secret`. */
export async function installSecretApi(dbStub: DbStub, owner: AuthContext, secret = SECRET) {
  await dbStub.createRecord(
    owner,
    "flamingo:apis",
    { hosts: ["api.example.com"], auth: { type: "headers", headers: { Authorization: { $secret: secret } }, query: {} } },
    { id: "example" },
  );
}

/** The secret, as the database decrypts it to call the API. */
export async function readSecret(dbStub: DbStub, owner: AuthContext): Promise<string | undefined> {
  const plan = await dbStub.planApiCall(owner, { host: "api.example.com", path: "/v1", method: "GET" });
  return plan.headers.Authorization;
}

export async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err) {
    const text = (err as Error).message;
    return JSON.parse(text.slice(text.indexOf("{"))).error as { code: string; retryable: boolean; details: Record<string, unknown> };
  }
  throw new Error("expected a rejection");
}

export function keyRows(dbStub: DbStub) {
  return runInDurableObject(dbStub, (_instance, state) =>
    state.storage.sql.exec<{ key_id: string; provider: string; key_ref: string | null; state: string }>(
      "SELECT key_id, provider, key_ref, state FROM _keys",
    ).toArray(),
  );
}

/** Move the database's clock past the revalidation window (time-travel, no sleeping). */
export function advanceKeyringClock(dbStub: DbStub, byMs: number) {
  return runInDurableObject(dbStub, (instance) => {
    const keyring = (instance as unknown as { keyring: DatabaseKeyring }).keyring;
    const now = keyring.clock.now();
    keyring.clock = { now: () => now + byMs };
  });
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

/** Run a database's alarm until none of its scheduled tasks is due (e.g. re-encryption has finished). */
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

/**
 * Run the organization's due rewraps to completion. Its alarm is set for "now" and the runtime may
 * already be running it, so this waits on the queue rather than on one alarm run.
 */
export async function runRewraps(orgStub: DurableObjectStub) {
  const due = () =>
    runInDurableObject(orgStub, (_i, state) =>
      state.storage.sql.exec("SELECT 1 FROM _key_rewraps WHERE next_attempt_at <= ?", Date.now()).toArray().length > 0,
    );
  if (await runDurableObjectAlarm(orgStub)) return;
  while (await due()) await runDurableObjectAlarm(orgStub);
}

/** Move an organization to a new customer key and let `dbStub` finish moving to it. */
export async function turnOnCustomerKeyAndSettle(org: Awaited<ReturnType<typeof setupOrg>>, dbStub: DurableObjectStub) {
  const key = await customerKey(org.orgId);
  await org.mcp("org_manage", { action: "set_encryption", provider: "aws-kms", ...key });
  await runRewraps(org.orgStub);
  await drainAlarms(dbStub);
  return key;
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
