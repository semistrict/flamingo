import { Page, Stack, Tabs, TabsList, TabsTrigger } from "flamingo/react";
import { createRootRoute, createRoute, createRouter, Outlet, RouterProvider, useLocation, useNavigate } from "flamingo/router";
import { Earthquakes } from "./earthquakes.jsx";
import { Sales } from "./sales.jsx";
import "./app.css";

const root = createRootRoute({ component: Layout });
const pages = [
  createRoute({ getParentRoute: () => root, path: "/", component: Sales }),
  createRoute({ getParentRoute: () => root, path: "/earthquakes", component: Earthquakes }),
];
const router = createRouter({ routeTree: root.addChildren(pages) });

export default function App() {
  return <RouterProvider router={router} />;
}

function Layout() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  return (
    <Page>
      <Stack gap="lg">
        <Tabs value={pathname} onValueChange={(to) => navigate({ to })}>
          <TabsList aria-label="Data">
            <TabsTrigger value="/">Sales</TabsTrigger>
            <TabsTrigger value="/earthquakes">Earthquakes</TabsTrigger>
          </TabsList>
        </Tabs>
        <Outlet />
      </Stack>
    </Page>
  );
}
