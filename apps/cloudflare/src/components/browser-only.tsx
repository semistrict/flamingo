import { lazy, Suspense, type ComponentType, type ReactNode } from "react";
import { ClientOnly } from "@tanstack/react-router";

/**
 * A component whose code loads when it is first shown, in the browser. Pages rendered in the Worker have
 * its `fallback`. Pass `import.meta.env.SSR ? null : () => import(...)`, which keeps that code out of the
 * Worker's bundle.
 */
export function browserOnly<P extends object>(
  load: (() => Promise<{ default: ComponentType<P> }>) | null,
): ComponentType<P & { fallback: ReactNode }> {
  if (!load) return ({ fallback }) => fallback;
  const Loaded = lazy(load) as unknown as ComponentType<P>;
  return ({ fallback, ...props }) => (
    <ClientOnly fallback={fallback}>
      <Suspense fallback={fallback}>
        <Loaded {...(props as unknown as P)} />
      </Suspense>
    </ClientOnly>
  );
}
