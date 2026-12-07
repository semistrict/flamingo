#!/usr/bin/env node
/**
 * End-to-end smoke test against the local Docker Compose Flamingo workerd cluster.
 *
 * Verifies through the Caddy load balancer (http://localhost:8787):
 *   1. SSR `/` and `/auth/me`
 *   2. Org bootstrap, database creation, record CRUD over Cap'n Web `/rpc`
 *   3. Asset upload + download across the shared cluster R2 bucket
 *   4. LiveQuery WebSocket real-time event delivery
 *   5. Checkpoint + rollback
 *   6. Live node failover (`docker compose stop flamingo-1`) with zero data loss
 */
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { newHttpBatchRpcSession } from "../../apps/cloudflare/node_modules/capnweb/dist/index.js";

const BASE_URL = (process.env.FLAMINGO_URL ?? "http://localhost:8787").replace(/\/+$/, "");
const PLATFORM_SECRET = process.env.PLATFORM_ADMIN_SECRET ?? "local-cluster-dev-secret";
const COMPOSE_FILE = process.env.FLAMINGO_COMPOSE_FILE ?? "deploy/workerd/compose.yaml";
const SKIP_FAILOVER = process.env.SKIP_FAILOVER === "1";

async function rpcCall(fn) {
  const root = newHttpBatchRpcSession(`${BASE_URL}/rpc`);
  try {
    return await fn(root);
  } finally {
    root[Symbol.dispose]?.();
  }
}

async function waitHealthy() {
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(`${BASE_URL}/auth/me`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Cluster at ${BASE_URL} did not respond on /auth/me`);
}

await waitHealthy();

// 1. SSR + /auth/me
const homeRes = await fetch(`${BASE_URL}/`);
assert.equal(homeRes.status, 200, "GET / should return 200");
const meRes = await fetch(`${BASE_URL}/auth/me`).then((r) => r.json());
assert.equal(meRes.authenticated, false);
console.log("1. PASS SSR `/` & `/auth/me`");

// 2. Bootstrap org & create DB + record
const boot = await fetch(`${BASE_URL}/_admin/bootstrap`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-Flamingo-Platform-Secret": PLATFORM_SECRET,
  },
  body: JSON.stringify({ orgName: "Docker Cluster Test Org" }),
}).then(async (r) => {
  if (!r.ok) throw new Error(`Bootstrap failed (${r.status}): ${await r.text()}`);
  return r.json();
});

const auth = { token: boot.ownerApiKey, orgId: boot.orgId };
const db = await rpcCall((root) => root.authenticate(auth).createDatabase({ name: "cluster-smoke" }));
const rec = await rpcCall((root) =>
  root.authenticate(auth).database(db.id).create("tasks", { title: "Initial task", done: false }),
);
assert.equal(rec.data.title, "Initial task");
console.log(`2. PASS Org (${boot.orgId}) + DB (${db.id}) + record (${rec.id})`);

// 3. Asset upload + repeated downloads (hits both nodes behind round-robin proxy)
const payload = "hello from clustered workerd R2!";
const uploaded = await fetch(
  `${BASE_URL}/v1/orgs/${boot.orgId}/dbs/${db.id}/assets/upload?filename=hello.txt`,
  {
    method: "POST",
    headers: { Authorization: `Bearer ${boot.ownerApiKey}`, "Content-Type": "text/plain" },
    body: payload,
  },
).then((r) => r.json());
assert.ok(uploaded.assetId, "Asset upload should return assetId");

const updated = await rpcCall((root) =>
  root.authenticate(auth).database(db.id).update(rec.path, { attachment: { $asset: uploaded.assetId } }),
);
for (let i = 0; i < 4; i++) {
  const text = await fetch(updated.data.attachment.url).then((r) => r.text());
  assert.equal(text, payload, `Asset download attempt ${i + 1} should match`);
}
console.log(`3. PASS Shared R2 asset (${uploaded.assetId}) verified across 4 round-robin reads`);

// 4. LiveQuery WebSocket real-time push
const wsUrl = `${BASE_URL.replace(/^http/, "ws")}/v1/orgs/${boot.orgId}/dbs/${db.id}/realtime?token=${encodeURIComponent(boot.ownerApiKey)}`;
const ws = new WebSocket(wsUrl);
try {
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ op: "subscribe", subId: "s1", collection: "tasks" }));
    });
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.op === "subscribed") resolve();
      else if (msg.op === "error") reject(new Error(JSON.stringify(msg)));
    });
    setTimeout(() => reject(new Error("WS subscribe timeout")), 5000);
  });

  const liveEvent = new Promise((resolve, reject) => {
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.op === "event" && msg.record?.data?.title === "Live cluster push") resolve(msg);
    });
    setTimeout(() => reject(new Error("WS live event timeout")), 5000);
  });

  await rpcCall((root) =>
    root.authenticate(auth).database(db.id).create("tasks", { title: "Live cluster push", done: false }),
  );
  const ev = await liveEvent;
  assert.equal(ev.event, "create");
  console.log("4. PASS LiveQuery WebSocket delivered live create event");
} finally {
  ws.close();
}

// 5. Checkpoint & rollback
const cp = await rpcCall((root) => root.authenticate(auth).database(db.id).admin().checkpoint("pre-failover"));
await rpcCall((root) => root.authenticate(auth).database(db.id).update(rec.path, { title: "Temporary edit" }));
await rpcCall((root) => root.authenticate(auth).database(db.id).admin().rollback(cp.checkpointId));
const restored = await rpcCall((root) => root.authenticate(auth).database(db.id).get(rec.path));
assert.equal(restored.data.title, "Initial task");
console.log(`5. PASS Checkpoint (${cp.checkpointId}) & rollback restored record state`);

// 6. Live node failover via Docker Compose
if (!SKIP_FAILOVER) {
  console.log("6. Stopping flamingo-1 to test live DO handoff to flamingo-2...");
  execFileSync("docker", ["compose", "-f", COMPOSE_FILE, "stop", "flamingo-1"], { stdio: "inherit" });
  try {
    // Allow Caddy's 2s health check to mark flamingo-1 down if it hasn't already.
    await new Promise((r) => setTimeout(r, 2500));

    const afterStop = await rpcCall((root) => root.authenticate(auth).database(db.id).get(rec.path));
    assert.equal(afterStop.data.title, "Initial task");
    const assetAfterStop = await fetch(afterStop.data.attachment.url).then((r) => r.text());
    assert.equal(assetAfterStop, payload);

    const writtenAfterStop = await rpcCall((root) =>
      root.authenticate(auth).database(db.id).create("tasks", { title: "Written on survivor node", done: true }),
    );
    assert.equal(writtenAfterStop.data.title, "Written on survivor node");
    console.log(`6. PASS Failover verified: read prior record + asset, wrote ${writtenAfterStop.id} on flamingo-2`);
  } finally {
    execFileSync("docker", ["compose", "-f", COMPOSE_FILE, "start", "flamingo-1"], { stdio: "inherit" });
  }
}

console.log("\nAll Flamingo clustered workerd checks passed.");
