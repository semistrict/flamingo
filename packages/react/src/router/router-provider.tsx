import { type AnyRouter, RouterProvider as TanStackRouterProvider } from "@tanstack/react-router";

const keys = new WeakMap<AnyRouter, number>();
let made = 0;

/** A key of its own for each router. */
function keyOf(router: AnyRouter): number {
  if (!keys.has(router)) keys.set(router, ++made);
  return keys.get(router)!;
}

/**
 * TanStack Router's `RouterProvider`. It starts only the first router it is given, and a hot update of
 * the module that makes the router gives it another: that one gets a provider of its own.
 */
export const RouterProvider: typeof TanStackRouterProvider = (props) => <TanStackRouterProvider key={keyOf(props.router)} {...props} />;
