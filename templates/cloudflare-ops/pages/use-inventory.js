import { useLive } from "flamingo/react";

/** What the last sync found in one account: `collection` is one of the cf_* collections. */
export function useInventory(collection, accountId) {
  const { records, loading } = useLive(collection, { limit: 200 });
  return { records: records.filter(({ data }) => data.accountId === accountId), loading };
}
