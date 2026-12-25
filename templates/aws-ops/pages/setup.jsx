import { Button, ConnectApi } from "flamingo/react";

/** Shown until the snapshot is of your own account. */
export function Setup({ aws }) {
  const { api, connected, canSync, sync } = aws;
  return (
    <ConnectApi
      api={api}
      name="AWS role"
      title="See your own account"
      show={!connected}
      action={
        <Button variant="outline" size="sm" disabled={!canSync || sync.pending} onClick={() => sync.run()}>
          Sync now
        </Button>
      }
    >
      These numbers are made up. Connect a role that trusts Flamingo, without any AWS key, and sync: a snapshot of your account takes their place.
    </ConnectApi>
  );
}
