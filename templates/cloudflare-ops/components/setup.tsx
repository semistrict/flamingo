import { Button, ConnectApi } from "flamingo/react";
import type { Cloudflare } from "@/lib/use-cloudflare";

/** Shown until the snapshot is of your own account. */
export function Setup({ cloudflare: { api, connected, canSync, sync } }: { cloudflare: Cloudflare }) {
  return (
    <ConnectApi
      api={api}
      name="Cloudflare"
      title="See your own account"
      show={!connected}
      action={
        <Button variant="outline" size="sm" disabled={!canSync || sync.pending} onClick={() => sync.run()}>
          Sync now
        </Button>
      }
    >
      These numbers are made up. Connect Cloudflare and sync: a snapshot of your account takes their place. No token ever reaches the page.
    </ConnectApi>
  );
}
