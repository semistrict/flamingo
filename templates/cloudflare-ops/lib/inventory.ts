import { useLive } from "flamingo/react";

/** What a sync finds in an account, by the collection that the CLOUDFLARE binding writes it to. */
export interface CloudflareInventory {
  cf_zones: InAccount & { name: string; status: string; plan: string; nameServers?: string[]; modifiedOn: string | null };
  cf_workers: InAccount & { scriptName: string; compatibilityDate?: string; usageModel?: string; handlers?: string[]; modifiedOn: string | null };
  cf_d1: InAccount & { name: string; uuid: string; numTables: number; fileSize: number; createdAt: string | null };
  cf_r2: InAccount & { name: string; location?: string; storageClass?: string; creationDate: string | null };
  cf_telemetry: InAccount & { service: string; requests: number; errors: number; subrequests: number; source?: string };
}

interface InAccount {
  accountId: string;
}

/** What the last sync found in one account. */
export function useInventory<Name extends keyof CloudflareInventory>(collection: Name, accountId?: string) {
  const { records, loading } = useLive<CloudflareInventory[Name]>(collection, { limit: 200 });
  return { records: records.filter(({ data }) => data.accountId === accountId), loading };
}
