// The page shows the last snapshot, which the CLOUDFLARE binding took: it never talks to Cloudflare
// itself, and there is no token to find in it. Every open page changes when anyone syncs.
import { Badge, Button, Page, Row, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Stack } from "flamingo/react";
import { Charts } from "./charts.jsx";
import { Inventory } from "./inventory.jsx";
import { Setup } from "./setup.jsx";
import { Summary } from "./summary.jsx";
import { useCloudflare } from "./use-cloudflare.js";
import "./app.css";

export default function App() {
  const cloudflare = useCloudflare();
  const { snapshot, connected, accounts, accountId, sync } = cloudflare;

  return (
    <Page>
      <title>Cloudflare Ops</title>
      <Stack gap="lg">
        <Row between>
          <div>
            <Row gap="sm">
              <h1>Cloudflare Ops</h1>
              <Badge variant={connected ? "success" : "warning"}>{connected ? "Connected" : "Sample Snapshot"}</Badge>
            </Row>
            <p className="muted">
              {snapshot?.lastSyncedAt
                ? `Account ${snapshot.activeAccountName} · Last synced ${new Date(snapshot.lastSyncedAt).toLocaleString()} by ${snapshot.lastSyncedBy}`
                : "No snapshots synced yet. Connect Cloudflare and click Sync to populate live inventory."}
            </p>
          </div>
          <Row gap="sm">
            <Select disabled={!accounts.length} value={accountId ?? null} onValueChange={cloudflare.setAccountId}>
              <SelectTrigger size="sm" aria-label="Cloudflare account">
                <SelectValue placeholder="Select account" />
              </SelectTrigger>
              <SelectContent>
                {accounts.map(({ data }) => (
                  <SelectItem key={data.accountId} value={data.accountId}>
                    {data.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button size="sm" disabled={!cloudflare.canSync || sync.pending} onClick={() => sync.run()}>
              {sync.pending ? "Syncing…" : "Sync from Cloudflare"}
            </Button>
          </Row>
        </Row>

        {!connected && <Setup cloudflare={cloudflare} />}
        {snapshot?.lastError && (
          <div className="warning" role="status">
            Partial sync notes: {snapshot.lastError}
          </div>
        )}
        <Summary snapshot={snapshot} accountId={accountId} />
        <Charts accountId={accountId} />
        <Inventory accountId={accountId} />
      </Stack>
    </Page>
  );
}
