import { createFileRoute, redirect } from "@tanstack/react-router";
import { getSettingsSectionState } from "@/server/console-fns.ts";
import { ConsoleSettingsSection } from "@/components/console-settings";
import { resolveLegacySettingsRedirect } from "@/components/console-ux-helpers.ts";

export const Route = createFileRoute("/settings/")({
  beforeLoad: ({ location }) => {
    const target = resolveLegacySettingsRedirect(location.searchStr, location.hash);
    if (target) {
      const qs = new URLSearchParams(target.search).toString();
      const href = `/settings/${target.params.section}${qs ? `?${qs}` : ""}${target.hash ? `#${target.hash}` : ""}`;
      throw redirect({
        href,
        replace: true,
      });
    }
  },
  loader: () => getSettingsSectionState({ data: { section: "general" } }),
  component: SettingsIndexRoute,
});

function SettingsIndexRoute() {
  const sectionData = Route.useLoaderData();
  return <ConsoleSettingsSection activeTab="general" sectionData={sectionData} />;
}
