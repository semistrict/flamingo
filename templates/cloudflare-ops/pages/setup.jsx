import { Badge, Button, Card } from "flamingo/react";

/** Shown until the snapshot is of your own accounts. */
export function Setup({ cloudflare }) {
  const { canSync, check, connect, sync } = cloudflare;
  return (
    <Card
      title="See your own account"
      description="These numbers are made up. Connect Cloudflare and sync: a snapshot of your account takes their place. No token ever reaches the page."
      actions={<Badge variant="warning">Sample data</Badge>}
      footer={
        <>
          <Button variant="primary" size="sm" disabled={connect.pending} onClick={() => connect.run()}>
            Connect Cloudflare
          </Button>
          <Button size="sm" disabled={!canSync || sync.pending} onClick={() => sync.run()}>
            Sync now
          </Button>
          <Button variant="ghost" size="sm" disabled={check.pending} onClick={() => check.run()}>
            Check again
          </Button>
        </>
      }
    />
  );
}
