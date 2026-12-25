/** Links and searches know the routes of the app. Checked as `types.test-d.tsx` is. */
import { createRootRoute, createRoute, createRouter, Link, RouterProvider, useNavigate } from "flamingo/router";

const root = createRootRoute();
const tasks = createRoute({
  getParentRoute: () => root,
  path: "/tasks",
  validateSearch: ({ page }: Record<string, unknown>) => ({ page: Number(page) || 1 }),
});
const task = createRoute({ getParentRoute: () => root, path: "/tasks/$id", component: Task });
const router = createRouter({ routeTree: root.addChildren([tasks, task]) });

declare module "flamingo/router" {
  interface Register {
    router: typeof router;
  }
}

export function Uses() {
  const navigate = useNavigate();
  const { id }: { id: string } = task.useParams();
  const { page }: { page: number } = tasks.useSearch();
  return (
    <>
      <RouterProvider router={router} />
      <Link to="/tasks/$id" params={{ id }}>{id}</Link>
      <button onClick={() => navigate({ to: "/tasks", search: { page: page + 1 } })}>Next</button>
      {/* @ts-expect-error there is no such page */}
      <Link to="/task">Tasks</Link>
      {/* @ts-expect-error a component is not a text */}
      {createRoute({ getParentRoute: () => root, path: "/about", component: "About" }).id}
      {/* @ts-expect-error which task */}
      <Link to="/tasks/$id">Task</Link>
    </>
  );
}

function Task() {
  return <h1>{task.useParams().id}</h1>;
}
