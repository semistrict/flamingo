import { z } from "zod";
import { BindingNameSchema } from "./code.ts";
import { MAX_SCHEDULE_NAME_LENGTH, ScheduleMethodNameSchema } from "./schedules.ts";

/**
 * Triggers call a stored binding's method because of a document: when one is written
 * (`on: ["create"]`), or when the time in one of its fields comes (`at: "remindAt"`).
 */

export const MAX_TRIGGERS_PER_DATABASE = 20;

export const TriggerWriteTypeSchema = z.enum(["create", "update", "delete"]);
export type TriggerWriteType = z.infer<typeof TriggerWriteTypeSchema>;

const triggerFields = {
  name: z
    .string()
    .trim()
    .min(1, "Trigger name is required.")
    .max(MAX_SCHEDULE_NAME_LENGTH, `Trigger name must be at most ${MAX_SCHEDULE_NAME_LENGTH} characters.`),
  /** Which documents: a path template, e.g. `tasks/{taskId}` or `channels/{channelId}/messages/{messageId}`. */
  match: z.string().trim().min(1),
  bindingName: BindingNameSchema,
  method: ScheduleMethodNameSchema,
};

/** Calls the method after documents are written. */
const WriteTriggerSchema = z.object({ ...triggerFields, on: z.array(TriggerWriteTypeSchema).min(1).max(3) }).strict();
/** Calls the method when the time in a document's field comes. */
const TimeTriggerSchema = z.object({ ...triggerFields, at: z.string().trim().min(1) }).strict();

export const TriggerSpecSchema = z.union([WriteTriggerSchema, TimeTriggerSchema], {
  error: "A trigger has a name, match, bindingName and method, and either 'on' (a list of create, update, delete) or 'at' (the field that holds a time).",
});
export type WriteTriggerSpec = z.infer<typeof WriteTriggerSchema>;
export type TimeTriggerSpec = z.infer<typeof TimeTriggerSchema>;
export type TriggerSpec = z.infer<typeof TriggerSpecSchema>;

/** A trigger as the site runs it, and how it is doing. */
export type TriggerStatus = TriggerSpec & {
  /** Documents it has yet to be called for, those whose time has not come included. */
  pending: number;
  /** When it is next called, if any document is pending. */
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: "ok" | "error" | null;
  lastError: string | null;
};
