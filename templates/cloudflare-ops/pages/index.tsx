// The page shows the last snapshot, which the CLOUDFLARE binding took: it never talks to Cloudflare
// itself, and there is no token to find in it. Every open page changes when anyone syncs.
import {
  Alert,
  Badge,
  Button,
  Page,
  PageAction,
  PageDescription,
  PageHeader,
  PageTitle,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Stack,
} from "flamingo/react";
import { createFileRoute } from "flamingo/router";
import { Charts } from "@/components/charts";
import { Inventory } from "@/components/inventory";
import { Setup } from "@/components/setup";
import { Summary } from "@/components/summary";
import { useCloudflare } from "@/lib/use-cloudflare";

export const Route = createFileRoute("/")({ component: Dashboard });

function Dashboard() {
  const cloudflare = useCloudflare();
  const { snapshot, connected, accounts, accountId, sync } = cloudflare;

  return (
    <Page>
      <Stack gap="lg">
        <title>Cloudflare Ops</title>
        <PageHeader>
          <PageTitle>
            Cloudflare Ops <Badge variant={connected ? "success" : "warning"}>{connected ? "Connected" : "Sample Snapshot"}</Badge>
          </PageTitle>
          <PageDescription>
            {snapshot?.lastSyncedAt
              ? `Account ${snapshot.activeAccountName} · Last synced ${new Date(snapshot.lastSyncedAt).toLocaleString()} by ${snapshot.lastSyncedBy}`
              : "No snapshots synced yet. Connect Cloudflare and click Sync to populate live inventory."}
          </PageDescription>
          <PageAction>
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
          </PageAction>
        </PageHeader>

        <Setup cloudflare={cloudflare} />
        {snapshot?.lastError && (
          <Alert variant="warning" role="status">
            Partial sync notes: {snapshot.lastError}
          </Alert>
        )}
        <Summary snapshot={snapshot} accountId={accountId} />
        <Charts accountId={accountId} />
        <Inventory accountId={accountId} />
      </Stack>
    </Page>
  );
}
