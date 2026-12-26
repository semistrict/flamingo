import type { ThemeAppearance } from "@flamingo/protocol";

/**
 * Setting up a connection from a live site: the shell's access dialog frames the Console's own setup form
 * (`/console/connect/:siteId/:apiId`), so what is typed there goes from Flamingo's page straight to Flamingo.
 * The two tell each other only what the types below say.
 */
const MESSAGE_TYPE = "flamingo:connection-setup";

export function connectionSetupPath(siteId: string, apiId: string): string {
  return `/console/connect/${encodeURIComponent(siteId)}/${encodeURIComponent(apiId)}`;
}

/** What the form tells the shell. */
export type SetupFormMessage =
  /** It can hear the shell now. */
  | { event: "ready" }
  /** The height that shows all of it without scrolling. */
  | { event: "height"; height: number }
  /** The connection exists. The site's access to it is still to be approved. */
  | { event: "saved" }
  | { event: "cancel" };

/** What the shell tells the form: how to look. */
export interface SetupShellMessage {
  appearance: ThemeAppearance;
}

function received(data: unknown): Record<string, unknown> | null {
  return typeof data === "object" && data !== null && "type" in data && data.type === MESSAGE_TYPE
    ? (data as Record<string, unknown>)
    : null;
}

export function toMessage(message: SetupFormMessage | SetupShellMessage) {
  return { type: MESSAGE_TYPE, ...message };
}

export function readFormMessage(data: unknown): SetupFormMessage | null {
  const message = received(data);
  switch (message?.event) {
    case "ready":
    case "saved":
    case "cancel":
      return { event: message.event };
    case "height":
      return typeof message.height === "number" && message.height > 0
        ? { event: "height", height: Math.ceil(message.height) }
        : null;
    default:
      return null;
  }
}

export function readShellMessage(data: unknown): SetupShellMessage | null {
  const appearance = received(data)?.appearance;
  return appearance === "light" || appearance === "dark" || appearance === "system" ? { appearance } : null;
}
