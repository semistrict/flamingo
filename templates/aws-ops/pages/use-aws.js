import { useState } from "react";
import { useAction, useApi, useEnv, useLive, useLoad } from "flamingo/react";

/** The last snapshot of AWS, whether it is of your own account, and what the viewer can do about it. */
export function useAws() {
  const { AWS_OPS } = useEnv();
  const api = useApi("aws", { reason: "Sync AWS Lambda, EC2, and S3 inventory via keyless OIDC." });
  const snapshot = useLive("aws_meta").byId.get("latest")?.data;
  const [chosenRegion, setRegion] = useState();
  const region = chosenRegion ?? snapshot?.region ?? "us-east-1";

  // Asked again when the access changes.
  const status = useLoad(AWS_OPS && [api.status?.grantState], () => AWS_OPS.status());

  const sync = useAction(
    async () => {
      const result = await AWS_OPS.sync(region);
      if (result.needsConnection) api.reload();
      return result;
    },
    { success: describeSync },
  );

  return {
    snapshot,
    api,
    connected: Boolean(snapshot?.connected) && !api.status?.needsGrant,
    canSync: Boolean(status.data?.canSync),
    region,
    setRegion,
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
