import { Badge, Button, Card } from "flamingo/react";

/** Shown until the snapshot is of your own accounts. */
export function Setup({ cloudflare }) {
  const { canSync, check, connect, sync } = cloudflare;
  return (
    <Card
      title="Connect Cloudflare for Live Snapshots"
      description="Showing a sample snapshot right now. Connect your Cloudflare API token or OAuth app right here — zero tokens in browser pages."
      actions={<Badge variant="warning">Sample data</Badge>}
      footer={
        <>
          <Button variant="primary" size="sm" disabled={connect.pending} onClick={() => connect.run()}>
            Connect Cloudflare
          </Button>
          <Button size="sm" disabled={!canSync || sync.pending} onClick={() => sync.run()}>
            I’ve connected — Sync now
          </Button>
          <Button variant="ghost" size="sm" disabled={check.pending} onClick={() => check.run()}>
            Recheck status
          </Button>
        </>
      }
    >
      <ol className="steps">
        <li>
          Click <strong>Connect Cloudflare</strong> below to open Flamingo’s access modal for the <code>cloudflare</code> connection (with
          automation enabled for server bindings).
        </li>
        <li>
          Click <strong>Sync from Cloudflare</strong> to replace the sample data with live snapshots across your team.
        </li>
      </ol>
    </Card>
  );
}
