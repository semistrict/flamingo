import { describe, expect, it } from "vitest";
import { newMessagePortRpcSession, type RpcTarget } from "capnweb";
import { FlamingoClient, type EnvConnection, type FlamingoTransport } from "@flamingo/client";
import {
  parseJsonc,
  type AuthContext,
  type BatchOperation,
  type DatabaseProjectManifest,
  type DatabaseRpcApi,
  type ProjectSeedDocument,
} from "@flamingo/protocol";
import MANIFEST from "../../../examples/polls/flamingo.jsonc?raw";
import RULES from "../../../examples/polls/flamingo.rules?raw";
import SEED from "../../../examples/polls/seed.jsonc?raw";
import POLLS_SOURCE from "../../../examples/polls/bindings/polls.ts?raw";
import { SiteDatabaseCapability } from "../src/rpc-gateway.ts";
import { env } from "./env.ts";
import { failure, setup } from "./code-setup.ts";

const ORIGIN = "https://flamingo.test";

/** examples/polls as `flamingo sync --create --seed` would install it, with Ada as owner and Ben a member. */
async function pollsExample() {
  const t = await setup("polls", { owner: "Ada", member: "Ben" });
  const manifest = parseJsonc<DatabaseProjectManifest>(MANIFEST);
  await t.dbStub.rulesApply(t.owner, { rules: RULES, indexes: manifest.indexes ?? [], indexedFields: manifest.indexedFields ?? [] });
  const { documents } = parseJsonc<{ documents: ProjectSeedDocument[] }>(SEED);
  const operations: BatchOperation[] = documents.map((d) => ({ op: "create", collection: d.collection, id: d.id, data: d.data }));
  await t.backend.recordsMutate(t.owner, { databaseId: t.databaseId, operations });
  const installed = await t.backend.bindingsInstall(t.owner, {
    databaseId: t.databaseId,
    name: "POLLS",
    binding: { description: manifest.bindings!.POLLS!.description, source: POLLS_SOURCE },
  });
  // Every member agents call is annotated, so its declarations say exactly what it does.
  expect(installed).not.toHaveProperty("typeWarnings");
  return t;
}

/**
 * `env` of the page for `viewer`: the page's database capability served over Cap'n Web on a
 * `MessageChannel` (as the shell forwards it to the page), used through `FlamingoClient.env()`.
 */
async function pageEnv(t: Awaited<ReturnType<typeof setup>>, viewer: AuthContext) {
  const channel = new MessageChannel();
  newMessagePortRpcSession(channel.port1, new SiteDatabaseCapability(env, viewer, t.databaseId, ORIGIN) as unknown as RpcTarget);
  const db = newMessagePortRpcSession<DatabaseRpcApi>(channel.port2);
  const transport = {
    withDatabase: () => Promise.reject(new Error("the page uses env")),
    openDatabase: async (): Promise<EnvConnection> => ({ db: db as unknown as EnvConnection["db"], close: () => db[Symbol.dispose]() }),
  } as unknown as FlamingoTransport;
  return new FlamingoClient(transport).env<{ POLLS: any }>();
}

describe("examples/polls: a page and agents vote through POLLS, the only way to the locked polls and ballots", () => {
  it("lets members vote once each (changing their vote), keeps ballots secret, and shows agents the same totals", async () => {
    const t = await pollsExample();
    const ben = await pageEnv(t, t.member);
    try {
      expect(Object.keys(ben)).toEqual(["CALLER", "DB", "POLLS"]);
      // The seeded polls, newest first, as Ben sees them.
      const listed = await ben.POLLS.list();
      expect(listed.map((p: { id: string }) => p.id).sort()).toEqual(["offsite", "standup"]);
      expect(listed.find((p: { id: string }) => p.id === "offsite")).toMatchObject({
        question: "Where should the team offsite be?",
        counts: [0, 0, 0],
        open: true,
        mine: null,
        canClose: false,
      });

      // Neither polls nor ballots are reachable directly, even through the page's own env.DB.
      expect(await failure(ben.DB.get("polls/offsite"))).toMatchObject({ code: "RULE_DENIED" });
      expect(await failure(ben.DB.query({ collection: "ballots" }))).toMatchObject({ code: "RULE_DENIED" });
      expect(await failure(ben.DB.update("polls/offsite", { counts: [99, 0, 0] }))).toMatchObject({ code: "RULE_DENIED" });

      // Pipelined: poll() and vote() in one round trip. Voting again changes the vote, never adds one.
      expect(await ben.POLLS.poll("offsite").vote("Kyoto")).toEqual({
        results: [
          { choice: "Lisbon", votes: 0 },
          { choice: "Kyoto", votes: 1 },
          { choice: "Mexico City", votes: 0 },
        ],
        ballots: 1,
        open: true,
      });
      expect((await ben.POLLS.poll("offsite").vote("Lisbon")).results.map((r: { votes: number }) => r.votes)).toEqual([1, 0, 0]);
      expect((await failure(ben.POLLS.poll("offsite").vote("Paris"))).message).toContain("'Paris' is not a choice");
      expect(await ben.POLLS.poll("offsite").summary()).toMatchObject({ mine: "Lisbon", ballots: 1 });
    } finally {
      ben.close();
    }

    // Ada's agent's code sees the same totals: one binding, for pages and agents alike.
    const run = await t.backend.codeExecute(t.owner, {
      databaseId: t.databaseId,
      code: `export default async (env) => {
        await env.POLLS.poll("offsite").vote("Kyoto");
        return env.POLLS.poll("offsite").results();
      }`,
    });
    expect(run.result).toEqual({
      results: [
        { choice: "Lisbon", votes: 1 },
        { choice: "Kyoto", votes: 1 },
        { choice: "Mexico City", votes: 0 },
      ],
      ballots: 2,
      open: true,
    });
  });

  it("lets anyone open a poll, and only its opener or an owner close it", async () => {
    const t = await pollsExample();
    const ben = await pageEnv(t, t.member);
    try {
      const poll = ben.POLLS.open("Lunch?", ["Tacos", "Ramen"]);
      const id: string = await poll.id;
      expect(await poll.summary()).toMatchObject({ question: "Lunch?", openedBy: "Ben", canClose: true, open: true });
      expect((await failure(ben.POLLS.open("Lunch?", ["Tacos", "Tacos"]))).message).toContain("choices must differ");

      // Ben may not close the seeded polls; Ada (an owner) may close Ben's.
      expect((await failure(ben.POLLS.poll("standup").close())).message).toContain("only whoever opened this poll");
      const ada = await pageEnv(t, t.owner);
      try {
        expect(await ada.POLLS.poll(id).close()).toMatchObject({ open: false });
      } finally {
        ada.close();
      }
      // A closed poll takes no votes, and lists after the open ones.
      expect((await failure(ben.POLLS.poll(id).vote("Tacos"))).message).toContain("this poll is closed");
      expect((await ben.POLLS.list()).map((p: { id: string; open: boolean }) => [p.id, p.open]).at(-1)).toEqual([id, false]);
    } finally {
      ben.close();
    }
  });
});
