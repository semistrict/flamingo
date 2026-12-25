import { useState } from "react";
import { useAction, useApi, useEnv, useLive, useLoad } from "flamingo/react";

/** The last snapshot, whether it is of your own accounts, which of them is shown, and what the viewer can do. */
export function useCloudflare() {
  const { CLOUDFLARE } = useEnv();
  const api = useApi("cloudflare", { reason: "Sync Cloudflare accounts, zones, Workers, D1, and R2 inventory." });
  const snapshot = useLive("cf_meta").byId.get("latest")?.data;
  const accounts = useLive("cf_accounts").records;
  const [chosenAccountId, setAccountId] = useState();
  const accountId = chosenAccountId ?? snapshot?.activeAccountId ?? accounts[0]?.data.accountId;

  // Asked again when the access changes.
  const status = useLoad(CLOUDFLARE && [api.status?.grantState], () => CLOUDFLARE.status());

  const sync = useAction(
    async () => {
      const result = await CLOUDFLARE.sync(accountId);
      if (result.needsConnection) api.reload();
      if (result.accountId) setAccountId(result.accountId);
      return result;
    },
    { success: describeSync },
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

function describeSync({ ok, needsConnection, message }) {
  if (ok) return { title: "Cloudflare snapshot synced", description: message };
  return { title: needsConnection ? "Cloudflare connection required" : "Sync failed", description: message, variant: "warning" };
}
