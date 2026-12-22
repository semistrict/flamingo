import { EMBED_PARAMETER } from "@flamingo/protocol";
import { EMBED_ORGANIZATION_ATTRIBUTE } from "../embed/wire.ts";
import { HostChannel } from "./embed/host-channel.ts";
import { showScreen } from "./embed/screen.ts";
import { EmbedSession } from "./embed/session.ts";

/**
 * The shell of a hosted page inside another app (its address with `?flamingo_embed=1`). Like the
 * normal shell (`shell.ts`) it frames the page in a sandbox and is that page's only way out; unlike
 * it, it goes by what the app around it says about the viewer, never by the browser's cookies, and
 * relays between that app and the page.
 */
async function main(): Promise<void> {
  if (window.parent === window) {
    // Opened on its own: go to the page itself.
    const url = new URL(location.href);
    url.searchParams.delete(EMBED_PARAMETER);
    location.replace(url);
    return;
  }
  const channel = await HostChannel.connect(() =>
    showScreen({
      title: "This page can't be shown here",
      text: "The app around it has no web address of its own that Flamingo could give access to.",
    }),
  );
  new EmbedSession(channel, document.documentElement.getAttribute(EMBED_ORGANIZATION_ATTRIBUTE));
}

void main();
