import { Badge, Button, Card } from "flamingo/react";

/** Shown until the snapshot is of your own account. */
export function Setup({ aws }) {
  return (
    <Card
      title="See your own account"
      description="These numbers are made up. Connect a role that trusts Flamingo, without any AWS key, and sync: a snapshot of your account takes their place."
      actions={<Badge variant="warning">Sample data</Badge>}
      footer={
        <>
          <Button variant="primary" size="sm" disabled={aws.connect.pending} onClick={() => aws.connect.run()}>
            Connect AWS role
          </Button>
          <Button size="sm" disabled={!aws.canSync || aws.sync.pending} onClick={() => aws.sync.run()}>
            Sync now
          </Button>
          <Button variant="ghost" size="sm" disabled={aws.check.pending} onClick={() => aws.check.run()}>
            Check again
          </Button>
        </>
      }
    />
  );
}
