import type { LiveRecord } from "flamingo/react";

export const number = (value?: number) => (Number.isFinite(value) ? value!.toLocaleString() : "—");

export const usd = (value?: number) => (Number.isFinite(value) ? value!.toLocaleString("en-US", { style: "currency", currency: "USD" }) : "—");

/** The sum of a field of all records. */
export const sum = <Data extends object>(records: readonly LiveRecord<Data>[], field: keyof Data) =>
  records.reduce((total, { data }) => total + Number(data[field] ?? 0), 0);
