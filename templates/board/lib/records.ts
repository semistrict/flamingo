// The board's records, as live queries give them.
import type { LiveRecord } from "flamingo/react";
import type { ChannelDoc, InboxDoc, MessageDoc, ScheduleDoc, TaskDoc } from "@/bindings/board";

export type Message = LiveRecord<MessageDoc>;
export type Channel = LiveRecord<ChannelDoc>;
export type Task = LiveRecord<TaskDoc>;
export type InboxItem = LiveRecord<InboxDoc>;
export type Schedule = LiveRecord<ScheduleDoc>;

export interface PersonDoc {
  uid: string;
  /** What `@mentions` use. */
  handle: string;
  name: string;
  /** Whom they may also write as. */
  profiles: string[];
}
