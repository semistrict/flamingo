/** What was sold in a month, in dollars, by where. A record of `sales`, and a row of a file. */
export interface Month {
  /** Such as 2026-03, which is also the record's ID. */
  month: string;
  online: number;
  retail: number;
}
