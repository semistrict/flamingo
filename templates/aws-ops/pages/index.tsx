// The page shows the last snapshot, which the AWS_OPS binding took: it never talks to AWS itself, and
// there is no key to find in it. Every open page changes when anyone syncs.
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
import { useAws } from "@/lib/use-aws";

const REGIONS = ["us-east-1", "us-east-2", "us-west-2", "eu-west-1", "eu-central-1", "af-south-1", "ap-southeast-1", "ap-northeast-1"];

export const Route = createFileRoute("/")({ component: Dashboard });

function Dashboard() {
  const aws = useAws();
  const { snapshot, connected, region } = aws;
  const regions = REGIONS.includes(region) ? REGIONS : [...REGIONS, region];

  return (
    <Page>
      <Stack gap="lg">
        <title>AWS Ops</title>
        <PageHeader>
          <PageTitle>
            Keyless AWS Ops <Badge variant={connected ? "success" : "warning"}>{connected ? "OIDC Connected" : "Sample Snapshot"}</Badge>
          </PageTitle>
          <PageDescription>
            {snapshot?.lastSyncedAt
              ? `${snapshot.accountLabel} · Updated ${new Date(snapshot.lastSyncedAt).toLocaleString()} (${snapshot.lastSyncedBy})`
              : "Connect a keyless AWS IAM Role (OIDC) to sync live snapshots."}
          </PageDescription>
          <PageAction>
            <Select value={region} onValueChange={aws.setRegion}>
              <SelectTrigger size="sm" aria-label="AWS region">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {regions.map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button size="sm" disabled={!aws.canSync || aws.sync.pending} onClick={() => aws.sync.run()}>
              {aws.sync.pending ? "Syncing…" : "Sync from AWS"}
            </Button>
          </PageAction>
        </PageHeader>

        <Setup aws={aws} />
        {snapshot?.lastError && (
          <Alert variant="warning" role="status">
            Partial sync notes: {snapshot.lastError}
          </Alert>
        )}
        <Summary snapshot={snapshot} />
        <Charts />
        <Inventory />
      </Stack>
    </Page>
  );
}
