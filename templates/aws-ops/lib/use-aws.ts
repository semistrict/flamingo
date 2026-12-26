import { useState } from "react";
import { toast, useAction, useApi, useEnv, useLive, useLoad } from "flamingo/react";
import type AwsOps from "@/bindings/aws-ops";

/** The last snapshot, as a whole. */
export interface Snapshot {
  connected: boolean;
  region: string;
  accountLabel: string;
  lastSyncedAt: string | null;
  lastSyncedBy: string | null;
  monthlySpendUsd?: number;
  budgetUsd?: number;
  lastError: string | null;
}

export type Aws = ReturnType<typeof useAws>;

/** The last snapshot of AWS, whether it is of your own account, and what the viewer can do about it. */
export function useAws() {
  const { AWS_OPS } = useEnv<{ AWS_OPS: AwsOps }>();
  const api = useApi("aws", { reason: "Sync AWS Lambda, EC2, and S3 inventory via keyless OIDC." });
  const snapshot = useLive<Snapshot>("aws_meta").byId.get("latest")?.data;
  const [chosenRegion, setRegion] = useState<string>();
  const region = chosenRegion ?? snapshot?.region ?? "us-east-1";

  // Asked again when the access changes.
  const status = useLoad(AWS_OPS && [api.status?.grantState], () => AWS_OPS.status());

  const sync = useAction(
    async () => {
      const { ok, needsConnection, message } = await AWS_OPS.sync(region);
      if (needsConnection) api.reload();
      if (!ok) toast.warning(needsConnection ? "Connect an AWS role first" : "AWS sync failed", { description: message });
      return ok ? message : null;
    },
    { success: (message) => message },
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
