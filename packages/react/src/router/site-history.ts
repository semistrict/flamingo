import { siteAddress } from "@flamingo/client/site-address";
import { createBrowserHistory, type RouterHistory } from "@tanstack/react-router";

/** What TanStack's browser history keeps in the state of each entry: its place in the history, and its name. */
interface EntryState {
  __TSR_index?: number;
}

/**
 * TanStack's browser history, of the site in place of the browser. A site is in a sandboxed frame, whose
 * own address is Flamingo's: the site's is `site.location`, and `site.navigate()` changes it.
 */
export function createSiteHistory(): RouterHistory {
  return createBrowserHistory({ window: siteWindow() });
}

/** The part of `window` that `createBrowserHistory()` uses. It puts functions of its own in place of `history`'s. */
function siteWindow() {
  const site = siteAddress();
  const onPop = new Set<() => void>();
  /** While the history itself changes the address, or is told of a change that has been made. */
  let known = false;
  const knowing = (work: () => void) => {
    known = true;
    try {
      work();
    } finally {
      known = false;
    }
  };
  const change = (replace: boolean) => (state: unknown, _title: string, href?: string) =>
    known ? undefined : knowing(() => site.navigate(href ?? site.getLocation().href, { replace, state }));

  const history = {
    get state() {
      return site.getLocation().state;
    },
    get length() {
      return window.history.length;
    },
    pushState: change(false),
    replaceState: change(true),
    back: () => site.back(),
    forward: () => site.forward(),
    go: (delta: number) => site.go(delta),
  };

  let at = { index: 0, href: site.getLocation().href };
  site.subscribe(({ href, state }) => {
    let index = (state as EntryState | null)?.__TSR_index;
    const isNew = index === undefined;
    // From a plain link or `site.navigate()`: the entry gets its place, by which Back is told from Forward later.
    index ??= href === at.href ? at.index : at.index + 1;
    at = { index, href };
    if (known) return;
    if (!isNew) return onPop.forEach((listener) => listener());
    const key = crypto.randomUUID();
    knowing(() => {
      site.navigate(href, { replace: true, state: { ...(state as object | null), key, __TSR_key: key, __TSR_index: index } });
      history.pushState(null, "", href);
    });
  });

  return {
    document,
    history,
    get location() {
      const { path, search, hash, href } = site.getLocation();
      return { pathname: path, search, hash, href };
    },
    addEventListener: (type: string, listener: () => void, options?: AddEventListenerOptions) =>
      type === "popstate" ? void onPop.add(listener) : window.addEventListener(type, listener, options),
    removeEventListener: (type: string, listener: () => void, options?: EventListenerOptions) =>
      type === "popstate" ? void onPop.delete(listener) : window.removeEventListener(type, listener, options),
  };
}
