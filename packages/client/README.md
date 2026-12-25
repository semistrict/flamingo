# @semistrict/flamingo-client

The TypeScript SDK for [Flamingo](https://flamingo.semistrict.com), for servers, scripts and apps of your own.
It works in browsers, Node.js, Bun, Deno and Cloudflare Workers.

```sh
npm install @semistrict/flamingo-client
```

```ts
import { createClient, op } from "@semistrict/flamingo-client";

const db = createClient({
  url: "https://flamingo.semistrict.com",
  orgId: "org_your_org",
  siteId: "site_your_site",
  getToken: () => process.env.FLAMINGO_TOKEN!,
});

await db.collection("events").create({ kind: "started", at: op.serverTimestamp() });
```

Pages that Flamingo hosts need no package: they import `flamingo/react` or `/__flamingo/client.js`.

See the [guide](https://flamingo.semistrict.com/docs/client-sdk) for queries, live queries, batches and assets.
