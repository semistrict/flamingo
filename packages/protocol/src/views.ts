import { z } from "zod";

export const DEFAULT_VIEW_EVAL_TIMEOUT_MS = 20_000;
export const MAX_VIEW_EVAL_TIMEOUT_MS = 60_000;

export const ViewNameSchema = z.string().trim().min(1).max(48).regex(/^[^\p{C}]+$/u);
export const ViewRefSchema = z.string().regex(/^e[1-9][0-9]{0,12}$/).describe("Element reference from this tab’s view_snapshot, e.g. e7.");
export const ViewPointSchema = z.object({
  ref: ViewRefSchema.optional(),
  text: z.string().min(1).max(1024).optional(),
  selector: z.string().trim().min(1).max(256).optional(),
  top: z.int().min(0).max(100_000_000).optional(),
});

export type ViewTarget = z.infer<typeof ViewPointSchema>;
export type ViewEdit =
  | { action: "start"; ref: string }
  | { action: "start"; selector: string }
  | { action: "set"; text: string; stream?: boolean }
  | { action: "append"; text: string }
  | { action: "finish" | "cancel" };
export type ViewElement = { ref: string } | { selector: string };
export type ViewAction =
  | ({ action: "click" } & ViewElement)
  | { action: "eval"; expression: string; timeoutMs: number; ref?: string }
  | { action: "snapshot" }
  | { action: "edit"; edit: ViewEdit }
  | { action: "read" }
  | ({ action: "point" } & ViewTarget);

// Paths from location.pathname are URL-encoded. Keep the socket attachment bounded.
const viewRoute = z.string().max(512).regex(/^\/[!-~]*$/);
export const ViewStateSchema = z.object({
  route: viewRoute,
  clicked: z.literal(true).optional(),
  // The page returns data, never objects or capabilities across the page bridge.
  valueJson: z.string().max(32768).optional(),
  snapshot: z.string().max(48000).optional(),
  editing: z.string().max(256).nullable().optional(),
  followingEdits: z.boolean().optional(),
  top: z.number().finite(),
  height: z.number().nonnegative(),
  documentHeight: z.number().nonnegative(),
  heading: z.string().max(160).nullable(),
  selection: z.string().max(2048).nullable(),
  selectionTruncated: z.boolean(),
});

export type ViewState = z.infer<typeof ViewStateSchema>;
export type ViewResult = { state: ViewState } | { error: string; timedOut?: boolean };
export interface ViewInfo { name: string; route: string; control?: boolean }
export interface ViewLink extends ViewInfo { url: string; expiresAt: string }

// Private to one page's socket. The request nonce only correlates a reply on that same socket.
export const ViewClientFrameSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("view_join"), invitation: z.string().uuid(), route: viewRoute, supportsControl: z.boolean().optional() }),
  z.object({ op: z.literal("view_allow_control") }),
  z.object({ op: z.literal("view_route"), route: viewRoute }),
  z.object({
    op: z.literal("view_reply"), nonce: z.string().uuid(),
    result: z.union([z.object({ state: ViewStateSchema }), z.object({ error: z.string().max(256), timedOut: z.boolean().optional() })]),
  }),
]);
export type ViewServerFrame =
  | { op: "view_live"; session: string; agent: string; name: string; control?: boolean; requestControl?: boolean }
  | { op: "view_action"; nonce: string; request: ViewAction };
