import { createRouter as createTanStackRouter, Link } from "@tanstack/react-router";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/empty.tsx";
import { createSiteHistory } from "./site-history.ts";

/**
 * TanStack Router's `createRouter()`, for a site: `createRouter({ routeTree })`. It follows the site's
 * address, puts a page back to where it was scrolled on Back, and leaves errors to the app's own
 * boundary, which can connect again.
 */
export const createRouter: typeof createTanStackRouter = (options) =>
  createTanStackRouter({
    history: createSiteHistory(),
    scrollRestoration: true,
    defaultNotFoundComponent: NotFound,
    disableGlobalCatchBoundary: true,
    ...options,
  } as typeof options);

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
