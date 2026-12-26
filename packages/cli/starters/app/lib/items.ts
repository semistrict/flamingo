import type { LiveRecord } from "flamingo/react";

/** `items/{id}`. flamingo.rules says who may read and write them. */
export interface ItemData {
  title: string;
  done: boolean;
}

export type Item = LiveRecord<ItemData>;
