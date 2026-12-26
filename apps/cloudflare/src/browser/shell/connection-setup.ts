import type { ThemeAppearance } from "@flamingo/protocol";
import { readFormMessage, toMessage } from "../../lib/connection-setup-frame.ts";

export interface ConnectionSetupFrame {
  element: HTMLIFrameElement;
  setAppearance(appearance: ThemeAppearance): void;
  /** Take it away, with whatever was typed in it. */
  remove(): void;
}

/**
 * Flamingo's own form that sets up a connection, in a frame of the shell's access dialog. It is hidden until the form
 * says how high it is. The site's page can neither read it nor speak for it: only messages of this frame's own window count.
 */
export function connectionSetupFrame(options: {
  url: string;
  title: string;
  appearance: ThemeAppearance;
  onShown: () => void;
  onSaved: () => void;
  onCancel: () => void;
}): ConnectionSetupFrame {
  const { origin } = new URL(options.url);
  let { appearance } = options;
  const element = document.createElement("iframe");
  element.className = "setup-frame";
  element.title = options.title;
  // Its buttons that copy a redirect URI or a trust policy, when the site is on an organization's subdomain.
  element.allow = "clipboard-write";
  element.src = options.url;

  const sendAppearance = () => element.contentWindow?.postMessage(toMessage({ appearance }), origin);
  const onMessage = (event: MessageEvent) => {
    if (event.source !== element.contentWindow || event.origin !== origin) return;
    const message = readFormMessage(event.data);
    switch (message?.event) {
      case "ready":
        return sendAppearance();
      case "height": {
        const first = !element.style.height;
        element.style.height = `${message.height}px`;
        if (first) options.onShown();
        return;
      }
      case "saved":
        return options.onSaved();
      case "cancel":
        return options.onCancel();
    }
  };
  window.addEventListener("message", onMessage);

  return {
    element,
    setAppearance(next) {
      appearance = next;
      sendAppearance();
    },
    remove() {
      window.removeEventListener("message", onMessage);
      element.remove();
    },
  };
}
