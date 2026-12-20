import { throwHttpError } from "@flamingo/client";
import { API_CONNECTED_MESSAGE, FlamingoError, isValidApiId } from "@flamingo/protocol";
import { SITE_REQUEST_HEADER } from "../../sites/shell-config.ts";

export function assertValidApiId(apiId: string): void {
  if (typeof apiId !== "string" || !isValidApiId(apiId)) {
    throw new FlamingoError("INVALID_QUERY", "Invalid API identifier.", {
      hint: "Use a valid installed API ID from site.apis.list().",
    });
  }
}

export async function disconnectApiConnection(
  opts: { apiBase: string; isSharedViewActive: () => boolean },
  apiId: string,
): Promise<void> {
  if (opts.isSharedViewActive()) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Stop sharing this tab before disconnecting an account.");
  }
  assertValidApiId(apiId);
  const res = await fetch(`${opts.apiBase}/apis/${encodeURIComponent(apiId)}/connection`, {
    method: "DELETE",
    headers: { [SITE_REQUEST_HEADER]: "1" },
  });
  if (!res.ok) await throwHttpError(res);
}

export async function connectApiPopup(
  opts: { apiBase: string; databaseId: string },
  apiId: string,
): Promise<void> {
  assertValidApiId(apiId);
  // Open first, while the click still counts as user activation for the shell.
  const popup = window.open(
    `${opts.apiBase}/apis/${encodeURIComponent(apiId)}/connect`,
    `flamingo-connect-${opts.databaseId}-${apiId}`,
    "popup,width=560,height=720",
  );
  if (!popup) {
    throw new FlamingoError("INVALID_QUERY", "The sign-in popup was blocked.", {
      hint: "Call site.apis.connect() directly from a click handler.",
    });
  }
  // The popup cuts its link back to this window first (see the connect route); the callback
  // page reports success on a same-origin channel.
  await new Promise<void>((resolve) => {
    const channel = new BroadcastChannel(API_CONNECTED_MESSAGE);
    const done = () => {
      clearInterval(poll);
      channel.close();
      resolve();
    };
    channel.onmessage = (event: MessageEvent) => {
      const reply = event.data as { apiId?: unknown; databaseId?: unknown } | null;
      if (reply?.apiId === apiId && (!reply.databaseId || reply.databaseId === opts.databaseId)) done();
    };
    const poll = setInterval(() => {
      if (popup.closed) done();
    }, 500);
  });
}
