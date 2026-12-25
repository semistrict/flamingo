import { useEffect, useState } from "react";
import { useAction, useEnv, useLive, useSite } from "flamingo/react";

/** The last snapshot, whether it is of your own accounts, which of them is shown, and what the viewer can do. */
export function useCloudflare() {
  const { site } = useSite();
  const env = useEnv();
  const snapshot = useLive("cf_meta").byId.get("latest")?.data;
  const accounts = useLive("cf_accounts").records;
  const [access, setAccess] = useState({ canSync: false, needsGrant: false });
  const [chosenAccountId, setAccountId] = useState();
  const accountId = chosenAccountId ?? snapshot?.activeAccountId ?? accounts[0]?.data.accountId;

  const check = useAction(async () => {
    const [apis, status] = await Promise.all([site.apis.list(), env.CLOUDFLARE?.status()]);
    const cloudflare = apis.find((api) => api.id === "cloudflare");
    setAccess({ canSync: Boolean(status?.canSync), needsGrant: Boolean(cloudflare?.needsGrant) });
  });
  useEffect(() => {
    check.run();
  }, [env]);

  const connect = useAction(async () => {
    await site.apis.open("cloudflare").requestAccess({ reason: "Sync Cloudflare accounts, zones, Workers, D1, and R2 inventory." });
    await check.run();
  });

  const sync = useAction(
    async () => {
      const result = await env.CLOUDFLARE.sync(accountId);
      setAccess({ ...access, needsGrant: Boolean(result.needsConnection) });
      if (result.accountId) setAccountId(result.accountId);
      return result;
    },
    { success: describeSync },
  );

  return {
    snapshot,
    connected: Boolean(snapshot?.connected) && !access.needsGrant,
    canSync: access.canSync,
    accounts,
    accountId,
    setAccountId,
    check,
    connect,
    sync,
  };
}

function describeSync({ ok, needsConnection, message }) {
  if (ok) return { title: "Cloudflare snapshot synced", description: message };
  return { title: needsConnection ? "Cloudflare connection required" : "Sync failed", description: message, variant: "warning" };
}
