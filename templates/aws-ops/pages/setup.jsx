import { Badge, Button, Card } from "flamingo/react";

/** Shown until the snapshot is of your own account. */
export function Setup({ aws }) {
  return (
    <Card
      title="Connect Keyless AWS Role (OIDC)"
      description="Showing a Day-1 sample snapshot right now. Connect an AWS IAM Role via OIDC trust right here — Flamingo exchanges short-lived tokens with STS so zero static AWS keys ever exist."
      actions={<Badge variant="warning">Sample data</Badge>}
      footer={
        <>
          <Button variant="primary" size="sm" disabled={aws.connect.pending} onClick={() => aws.connect.run()}>
            Connect Keyless AWS Role (OIDC)
          </Button>
          <Button size="sm" disabled={!aws.canSync || aws.sync.pending} onClick={() => aws.sync.run()}>
            I’ve connected AWS — Sync now
          </Button>
          <Button variant="ghost" size="sm" disabled={aws.check.pending} onClick={() => aws.check.run()}>
            Recheck status
          </Button>
        </>
      }
    >
      <ol className="steps">
        <li>
          Click <strong>Connect Keyless AWS Role (OIDC)</strong> below to open Flamingo’s access modal for the <code>aws</code> connection
          (with automation enabled for server bindings).
        </li>
        <li>
          Click <strong>Sync from AWS</strong> to replace sample records with your live AWS environment.
        </li>
      </ol>
    </Card>
  );
}
