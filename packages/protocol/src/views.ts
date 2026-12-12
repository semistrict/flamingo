import { z } from "zod";

export const ViewNameSchema = z.string().trim().min(1).max(48).regex(/^[^\p{C}]+$/u);
export const ViewPointSchema = z.object({
  text: z.string().min(1).max(1024).optional(),
  selector: z.string().trim().min(1).max(256).optional(),
  top: z.int().min(0).max(100_000_000).optional(),
});

export type ViewTarget = z.infer<typeof ViewPointSchema>;
export type ViewAction =
  | { action: "read" }
  | ({ action: "point" } & ViewTarget);

// Paths from location.pathname are URL-encoded. Keep the socket attachment bounded.
const viewRoute = z.string().max(512).regex(/^\/[!-~]*$/);
export const ViewStateSchema = z.object({
  route: viewRoute,
  top: z.number().finite(),
  height: z.number().nonnegative(),
  documentHeight: z.number().nonnegative(),
  heading: z.string().max(160).nullable(),
  selection: z.string().max(2048).nullable(),
  selectionTruncated: z.boolean(),
});

export type ViewState = z.infer<typeof ViewStateSchema>;
export type ViewResult = { state: ViewState } | { error: string };
export interface ViewInfo { name: string; route: string }
export interface ViewLink extends ViewInfo { url: string; expiresAt: string }

// Private to one page's socket. The request nonce only correlates a reply on that same socket.
export const ViewClientFrameSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("view_join"), invitation: z.string().uuid() }),
  z.object({ op: z.literal("view_accept"), route: viewRoute }),
  z.object({ op: z.literal("view_route"), route: viewRoute }),
  z.object({
    op: z.literal("view_reply"), nonce: z.string().uuid(),
    result: z.union([z.object({ state: ViewStateSchema }), z.object({ error: z.string().max(256) })]),
  }),
]);
export type ViewServerFrame =
  | { op: "view_offer"; session: string; agent: string; name: string }
  | { op: "view_live" }
  | { op: "view_action"; nonce: string; request: ViewAction };
