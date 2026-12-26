/**
 * `flamingo/router`: TanStack Router, on the address of the site. Its names and types are TanStack's,
 * without what is for servers and for other kinds of history.
 */
export { createRouter } from "./create-router.tsx";
export { RouterProvider } from "./router-provider.tsx";
export {
  Await,
  createFileRoute,
  createLazyFileRoute,
  createLink,
  createRootRoute,
  createRootRouteWithContext,
  createRoute,
  defer,
  getRouteApi,
  isNotFound,
  isRedirect,
  lazyRouteComponent,
  Link,
  linkOptions,
  Navigate,
  notFound,
  Outlet,
  redirect,
  retainSearchParams,
  stripSearchParams,
  useBlocker,
  useCanGoBack,
  useElementScrollRestoration,
  useLoaderData,
  useLoaderDeps,
  useLocation,
  useMatch,
  useMatches,
  useMatchRoute,
  useNavigate,
  useParams,
  useRouteContext,
  useRouter,
  useRouterState,
  useSearch,
} from "@tanstack/react-router";
export type { AnyRoute, AnyRouter, ErrorComponentProps, FileRoutesByPath, LinkOptions, LinkProps, NavigateOptions, Register, SearchSchemaInput } from "@tanstack/react-router";
