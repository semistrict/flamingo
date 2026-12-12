import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "./support/fixtures.ts";
import { bootstrapOrg, createDatabase } from "./support/flamingo.ts";
import { REPO_DIR, WorkerProcess } from "./support/worker-process.ts";

test("a CLI thread resumes its session and polls ordinary records across a Worker restart", async ({ stateRoot }) => {
  const worker = await WorkerProcess.start({
    name: "sessions", stateDir: join(stateRoot, "state"), logFile: join(stateRoot, "worker.log"),
  });
  try {
    const org = await bootstrapOrg(worker.url);
    const databaseId = await createDatabase(org, "Planning");
    const client = org.client(databaseId);
    const cli = async (...args: string[]) => {
      const { stdout } = await promisify(execFile)(process.execPath, [join(REPO_DIR, "packages/cli/src/bin.ts"), ...args], {
        env: {
          FLAMINGO_CONFIG_DIR: join(stateRoot, "config"),
          FLAMINGO_URL: org.baseUrl,
          FLAMINGO_TOKEN: org.token,
          FLAMINGO_DATABASE_ID: databaseId,
          T3CODE_THREAD_ID: "planning",
        },
      });
      return JSON.parse(stdout);
    };
    const info = await cli("session", "start", "--name", "Planning");
    expect(await cli("session", "ls")).toMatchObject([{ name: "Planning", id: info.id }]);
    const poll = ["poll", "tasks", "--where", '{"status":{"$eq":"pending"}}', "--timeout-ms", "0"];
    const initial = await cli(...poll);
    expect(initial.snapshot.records).toEqual([]);
    await client.collection("tasks").create({ status: "done" });
    await client.collection("tasks").create({ status: "pending", title: "Check totals" });
    await worker.restart();
    expect(await cli("session", "status")).toMatchObject({ id: info.id, name: "Planning" });
    const changes = await cli(...poll, "--after-seq", String(initial.lastSeq));
    expect(changes.events).toMatchObject([{ event: "create", record: { data: { title: "Check totals" } } }]);
    expect((await cli(...poll, "--after-seq", String(changes.lastSeq))).events).toEqual([]);
    expect((await cli(...poll)).snapshot.records).toMatchObject([{ data: { title: "Check totals" } }]);
    await cli("session", "end");
    expect(await cli("session", "status")).toBeNull();
  } finally {
    await worker.stop();
  }
});
