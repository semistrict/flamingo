import { useEffect, useSyncExternalStore } from "react";
import { toast } from "../components/toast.tsx";

let told = false;

/** Its file is gone once a new Flamingo is deployed, and a page that was open then still asks for it. */
function tellToReload(error: unknown): void {
  console.error("[flamingo] Part of flamingo/react did not load:", error);
  if (told) return;
  told = true;
  toast({ title: "Part of this page did not load", description: "Reload the page to see it in full.", variant: "warning", duration: 0 });
}

/**
 * A hook for a module that is loaded when a component first needs it: null until it is there. A page
 * shows something simpler meanwhile, and goes on with that if it does not load.
 */
export function lazyModule<M>(load: () => Promise<M>): (wanted?: boolean) => M | null {
  let module: M | null = null;
  let started = false;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  const start = () => {
    if (started) return;
    started = true;
    load().then((loaded) => {
      module = loaded;
      for (const listener of [...listeners]) listener();
    }, tellToReload);
  };
  return function useLazyModule(wanted = true) {
    useEffect(() => {
      if (wanted) start();
    }, [wanted]);
    return useSyncExternalStore(subscribe, () => module);
  };
}
