import { useEffect, useState } from "react";
import { useAction, useEnv, useLive, useSite } from "flamingo/react";

/** The last snapshot of AWS, whether it is of your own account, and what the viewer can do about it. */
export function useAws() {
  const { site } = useSite();
  const env = useEnv();
  const snapshot = useLive("aws_meta").byId.get("latest")?.data;
  const [access, setAccess] = useState({ canSync: false, needsGrant: false });
  const [chosenRegion, setRegion] = useState();
  const region = chosenRegion ?? snapshot?.region ?? "us-east-1";

  const check = useAction(async () => {
    const [apis, status] = await Promise.all([site.apis.list(), env.AWS_OPS?.status()]);
    const aws = apis.find((api) => api.id === "aws");
    setAccess({ canSync: Boolean(status?.canSync), needsGrant: Boolean(aws?.needsGrant) });
  });
  useEffect(() => {
    check.run();
  }, [env]);

  const connect = useAction(async () => {
    await site.apis.open("aws").requestAccess({ reason: "Sync AWS Lambda, EC2, and S3 inventory via keyless OIDC." });
    await check.run();
  });

  const sync = useAction(
    async () => {
      const result = await env.AWS_OPS.sync(region);
      setAccess({ ...access, needsGrant: Boolean(result.needsConnection) });
      return result;
    },
    { success: describeSync },
  );

  return {
    snapshot,
    connected: Boolean(snapshot?.connected) && !access.needsGrant,
    canSync: access.canSync,
    region,
    setRegion,
    check,
    connect,
    sync,
  };
}

function describeSync({ ok, needsConnection, message }) {
  if (ok) return { title: "AWS snapshot synced", description: message };
  const title = needsConnection ? "Keyless AWS OIDC connection required" : "AWS sync failed";
  return { title, description: message, variant: "warning" };
}

/** What the last sync found: `collection` is one of the aws_* collections. */
export const useInventory = (collection, options) => useLive(collection, { limit: 200, ...options });
