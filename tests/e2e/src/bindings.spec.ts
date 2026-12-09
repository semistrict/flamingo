import { expect } from "@playwright/test";
import { test } from "./support/fixtures.ts";
import { bootstrapOrg, createDatabase } from "./support/flamingo.ts";
import { signInToSite, siteUrl } from "./support/site.ts";

/**
 * A page and an agent use the same stored binding, as the same objects: the page through
 * `db.env()` (its shell forwards the binding's capability from the Worker over Cap'n Web), the
 * agent's client over a WebSocket of its own, and the agent's code through `code_execute`.
 */

/** Polls as objects: ballots are locked away by rules, so voting goes through here, once per caller. */
const POLLS = `import { RpcTarget } from "cloudflare:workers";

class Poll extends RpcTarget {
  #env: BindingEnv;
  #id: string;
  constructor(env: BindingEnv, id: string) {
    super();
    this.#env = env;
    this.#id = id;
  }

  /** Vote once, as whoever calls: the totals after it. */
  async vote(choice: string): Promise<Record<string, number>> {
    const id = this.#id + "." + this.#env.CALLER.uid;
    if (await this.#env.DB.get("ballots/" + id)) throw new Error("already voted");
    await this.#env.DB.create("ballots", { poll: this.#id, choice }, { id });
    return this.results();
  }

  async results(): Promise<Record<string, number>> {
    const { records } = await this.#env.DB.query({ collection: "ballots" });
    const totals: Record<string, number> = {};
    for (const { data } of records) {
      if (data.poll === this.#id) totals[String(data.choice)] = (totals[String(data.choice)] ?? 0) + 1;
    }
    return totals;
  }
}

/** Polls: vote once each; nobody reads the ballots. */
export default class Polls {
  declare private env: BindingEnv;
  poll(id: string): Poll {
    return new Poll(this.env, id);
  }
}`;

const RULES = `function isOrgMember() {
  return request.auth != null && request.auth.token.flamingo.org_member == true;
}
match /flamingo:pages/{pageId} {
  allow read: if isOrgMember();
}
match /flamingo:bindings/{binding} {
  allow invoke: if isOrgMember() && binding == "POLLS";
}
// Nobody reaches ballots directly: only through POLLS.
match /ballots/{ballot} {
  allow read, write: if false;
}`;

const INDEX_HTML = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Polls</title></head>
  <body>
    <h1>Polls</h1>
    <div id="status">connecting</div>
    <div id="caller"></div>
    <div id="env"></div>
    <div id="direct"></div>
    <button id="vote">Vote yes</button>
    <div id="result"></div>
    <script type="module" src="./app.js"></script>
  </body>
</html>`;

const APP_JS = `import { createSiteClient, toFlamingoError } from "/__flamingo/client.js";

const show = (id, value) => {
  document.getElementById(id).textContent = typeof value === "string" ? value : JSON.stringify(value);
};
/** A failure as the page shows it: Flamingo's code, or a binding's own message (CODE_ERROR). */
const codeOf = (err) => {
  const error = toFlamingoError(err);
  return error.code === "CODE_ERROR" ? error.message : error.code;
};

const { db } = await createSiteClient();
const env = await db.env();
show("caller", env.CALLER.principalType);
show("env", Object.keys(env).join(","));
// env.DB is the viewer's database: rules keep ballots out of reach.
show("direct", await env.DB.query({ collection: "ballots" }).then(() => "read", codeOf));
document.getElementById("vote").addEventListener("click", async () => {
  // Pipelined: poll() and vote() go to the binding in one round trip.
  show("result", await env.POLLS.poll("p1").vote("yes").catch(codeOf));
});
show("status", "ready");
`;

test("a page and an agent use the same binding: db.env() through the shell, a client's WebSocket, and code_execute", async ({
  page,
  flamingo,
}) => {
  const org = await bootstrapOrg(flamingo.url, "Bindings E2E");
  const databaseId = await createDatabase(org, "polls");
  await org.mcp.call("rules_manage", { action: "apply", databaseId, bundle: { rules: RULES, indexes: [] } });
  await org.mcp.call("bindings_manage", {
    action: "install",
    databaseId,
    name: "POLLS",
    binding: { description: "Polls: vote once each; nobody reads the ballots.", source: POLLS },
  });
  await org.mcp.call("records_mutate", {
    databaseId,
    operations: [
      { op: "create", collection: "flamingo:pages", id: "pg_index", data: { route: "/", contentType: "text/html; charset=utf-8", body: INDEX_HTML } },
      {
        op: "create",
        collection: "flamingo:pages",
        id: "pg_app_js",
        data: { route: "/app.js", contentType: "application/javascript; charset=utf-8", body: APP_JS },
      },
    ],
  });

  // The page, as its viewer (the organization's admin, viewing as a member: Security Rules apply to
  // them): env holds the viewer, the database as them, and POLLS.
  await signInToSite(page, org, databaseId, 60_000);
  await page.goto(siteUrl(org, databaseId, "/?viewAs=member"));
  const site = page.frameLocator("#flamingo-site");
  await expect(site.locator("#status")).toHaveText("ready");
  await expect(site.locator("#caller")).toHaveText("user");
  await expect(site.locator("#env")).toHaveText("CALLER,DB,POLLS");
  await expect(site.locator("#direct")).toHaveText("RULE_DENIED");
  // A click votes through the binding (pipelined through the shell and the Worker to its isolate).
  await site.locator("#vote").click();
  await expect(site.locator("#result")).toHaveText('{"yes":1}');
  await site.locator("#vote").click();
  await expect(site.locator("#result")).toHaveText("already voted");

  // As themselves (an admin, whom rules never stop), the same env.DB reads the ballots.
  await page.goto(siteUrl(org, databaseId, "/?viewAs=developer"));
  await expect(site.locator("#status")).toHaveText("ready");
  await expect(site.locator("#direct")).toHaveText("read");

  // The agent, with a token: the same binding over its client's own WebSocket…
  const env = await org.client(databaseId).env<{ POLLS: any }>();
  try {
    expect(env.CALLER.principalType).toBe("agent");
    expect(await env.POLLS.poll("p1").vote("no")).toEqual({ yes: 1, no: 1 });
  } finally {
    env.close();
  }
  // …and from its code: the same objects, the votes the page and the client cast.
  const run = await org.mcp.call<{ result: unknown }>("code_execute", {
    databaseId,
    code: `export default (env) => env.POLLS.poll("p1").results()`,
  });
  expect(run.result).toEqual({ yes: 1, no: 1 });
});
