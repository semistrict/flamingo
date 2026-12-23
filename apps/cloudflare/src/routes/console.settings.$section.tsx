import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import {
  emptySettingsSectionState,
  getSettingsSectionState,
  isCanonicalConsoleSettingsSection,
  resolveConsoleSettingsSection,
  type ConsoleSettingsSection as ConsoleSettingsSectionId,
} from "@/server/console-fns.ts";
import { ConsoleSettingsSection, SETTINGS_TABS } from "@/components/console-settings";
import { sectionNeedsServerData } from "@/components/console-ux-helpers.ts";

const SECTION_LABELS = new Map<ConsoleSettingsSectionId, string>(
  SETTINGS_TABS.map((t) => [t.id, t.label]),
);

export const Route = createFileRoute("/console/settings/$section")({
  beforeLoad: ({ params, location }) => {
    const resolved = resolveConsoleSettingsSection(params.section);
    if (!resolved) {
      throw notFound();
    }
    if (!isCanonicalConsoleSettingsSection(params.section)) {
      const qs = location.searchStr ? (location.searchStr.startsWith("?") ? location.searchStr : `?${location.searchStr}`) : "";
      const hash = location.hash ? `#${location.hash}` : "";
      throw redirect({
        href: `/console/settings/${resolved}${qs}${hash}`,
        replace: true,
      });
    }
  },
  loader: ({ params }) => {
    const section = (resolveConsoleSettingsSection(params.section) ?? "general") as ConsoleSettingsSectionId;
    if (section !== "teams" && !sectionNeedsServerData(section)) {
      return emptySettingsSectionState(section);
    }
    return getSettingsSectionState({ data: { section } });
  },
  head: ({ params }) => {
    const section = resolveConsoleSettingsSection(params.section);
    const label = section ? SECTION_LABELS.get(section) : undefined;
    return {
      meta: [{ title: label ? `${label} — Settings — Flamingo Console` : "Settings — Flamingo Console" }],
    };
  },
  component: SettingsSectionRoute,
});

function SettingsSectionRoute() {
  const sectionData = Route.useLoaderData();
  const { section } = Route.useParams();
  const activeTab = resolveConsoleSettingsSection(section) ?? "general";

  return <ConsoleSettingsSection key={activeTab} activeTab={activeTab} sectionData={sectionData} />;
}
