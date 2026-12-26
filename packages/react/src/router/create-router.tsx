import { type AnyRoute, createRouter as createTanStackRouter, Link, type RouterOptions } from "@tanstack/react-router";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/empty.tsx";
import { createSiteHistory } from "./site-history.ts";

/**
 * TanStack Router's `createRouter()`, for a site: `createRouter({ routeTree })`. It follows the site's
 * address, puts a page back to where it was scrolled on Back, fades from one page to the next
 * (`defaultViewTransition: false` for none), and leaves errors to the app's own boundary, which can
 * connect again.
 */
export const createRouter: typeof createTanStackRouter = (options) =>
  createTanStackRouter({
    history: createSiteHistory(),
    scrollRestoration: true,
    defaultViewTransition: BETWEEN_PAGES,
    defaultNotFoundComponent: NotFound,
    disableGlobalCatchBoundary: true,
    ...options,
  } as typeof options);

/** Not for what a page keeps in the address's search, such as a filter that changes as one types. */
const BETWEEN_PAGES: RouterOptions<AnyRoute, "never">["defaultViewTransition"] = {
  types: ({ fromLocation, pathChanged }) => (fromLocation && pathChanged ? ["page"] : false),
};

function NotFound() {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>There is no page here</EmptyTitle>
        <EmptyDescription>
          The link may be wrong, or the page is gone. <Link to="/">Go to the start</Link>
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}
