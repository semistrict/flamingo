import { useState } from "react";
import { toast, useAction, useApi, useEnv, useLive, useLoad } from "flamingo/react";
import type CloudflareOps from "@/bindings/cloudflare";

/** The last snapshot, as a whole. */
export interface Snapshot {
  connected: boolean;
  activeAccountId: string;
  activeAccountName: string;
  lastSyncedAt: string | null;
  lastSyncedBy: string | null;
  analytics24h?: { requests: number; errors: number; subrequests: number } | null;
  lastError: string | null;
}

interface Account {
  accountId: string;
  name: string;
}

export type Cloudflare = ReturnType<typeof useCloudflare>;

/** The last snapshot, whether it is of your own accounts, which of them is shown, and what the viewer can do. */
export function useCloudflare() {
  const { CLOUDFLARE } = useEnv<{ CLOUDFLARE: CloudflareOps }>();
  const api = useApi("cloudflare", { reason: "Sync Cloudflare accounts, zones, Workers, D1, and R2 inventory." });
  const snapshot = useLive<Snapshot>("cf_meta").byId.get("latest")?.data;
  const accounts = useLive<Account>("cf_accounts").records;
  const [chosenAccountId, setAccountId] = useState<string>();
  const accountId = chosenAccountId ?? snapshot?.activeAccountId ?? accounts[0]?.data.accountId;

  // Asked again when the access changes.
  const status = useLoad(CLOUDFLARE && [api.status?.grantState], () => CLOUDFLARE.status());

  const sync = useAction(
    async () => {
      const { ok, needsConnection, message, accountId: synced } = await CLOUDFLARE.sync(accountId);
      if (needsConnection) api.reload();
      if (synced) setAccountId(synced);
      if (!ok) toast.warning(needsConnection ? "Connect Cloudflare first" : "Sync failed", { description: message });
      return ok ? message : null;
    },
    { success: (message) => message },
  );

  return {
    snapshot,
    api,
    connected: Boolean(snapshot?.connected) && !api.status?.needsGrant,
    canSync: Boolean(status.data?.canSync),
    accounts,
    accountId,
    setAccountId,
    sync,
  };
}
