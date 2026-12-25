import { Page, Stack, Tabs, TabsList, TabsTrigger, useLocation, useSite } from "flamingo/react";
import { Earthquakes } from "./earthquakes.jsx";
import { Sales } from "./sales.jsx";
import "./app.css";

export default function App() {
  const { path } = useLocation();
  const { site } = useSite();
  return (
    <Page>
      <Stack gap="lg">
        <Tabs value={path} onValueChange={(to) => site.navigate(to)}>
          <TabsList aria-label="Data">
            <TabsTrigger value="/">Sales</TabsTrigger>
            <TabsTrigger value="/earthquakes">Earthquakes</TabsTrigger>
          </TabsList>
        </Tabs>
        {path === "/earthquakes" ? <Earthquakes /> : <Sales />}
      </Stack>
    </Page>
  );
}
