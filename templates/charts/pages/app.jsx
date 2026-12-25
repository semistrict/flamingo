import { Page, Stack, Tabs, useLocation, useSite } from "flamingo/react";
import { Earthquakes } from "./earthquakes.jsx";
import { Sales } from "./sales.jsx";
import "./app.css";

const PAGES = [
  { value: "/", label: "Sales" },
  { value: "/earthquakes", label: "Earthquakes" },
];

export default function App() {
  const { path } = useLocation();
  const { site } = useSite();
  return (
    <Page>
      <Stack gap="lg">
        <Tabs aria-label="Data" tabs={PAGES} value={path} onChange={(to) => site.navigate(to)} />
        {path === "/earthquakes" ? <Earthquakes /> : <Sales />}
      </Stack>
    </Page>
  );
}
