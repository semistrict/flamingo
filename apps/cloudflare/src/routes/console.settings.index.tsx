import { createFileRoute } from "@tanstack/react-router";
import { getSettingsSectionState } from "@/server/console-fns.ts";
import { ConsoleSettingsSection } from "@/components/console-settings";

export const Route = createFileRoute("/console/settings/")({
  loader: () => getSettingsSectionState({ data: { section: "general" } }),
  component: SettingsIndexRoute,
});

function SettingsIndexRoute() {
  const sectionData = Route.useLoaderData();
  return <ConsoleSettingsSection activeTab="general" sectionData={sectionData} />;
}
