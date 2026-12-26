import { Button, ConnectApi } from "flamingo/react";
import type { Aws } from "@/lib/use-aws";

/** Shown until the snapshot is of your own account. */
export function Setup({ aws: { api, connected, canSync, sync } }: { aws: Aws }) {
  return (
    <ConnectApi
      api={api}
      name="AWS"
      title="See your own account"
      show={!connected}
      action={
        <Button variant="outline" size="sm" disabled={!canSync || sync.pending} onClick={() => sync.run()}>
          Sync now
        </Button>
      }
    >
      These numbers are made up. Connect AWS, with a role that trusts Flamingo or an access key, and sync: a snapshot of your account takes their place.
    </ConnectApi>
  );
}
