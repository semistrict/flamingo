import { BarChart3, Bot, Cloud, Users } from "lucide-react";
import type { DatabaseMeta, StarterCategory } from "@flamingo/protocol";
import { STARTER_SUMMARIES, type BundledStarterSummary } from "virtual:flamingo-starters-meta";
import { launchStarterDatabase } from "@/lib/launch-starter";
import { toastManager } from "@/components/ui/toast";

export type StarterCatalogEntry = BundledStarterSummary;

export const BUILTIN_STARTER_ORG_ID = "flamingo";

export const STARTER_CATALOG: readonly StarterCatalogEntry[] = STARTER_SUMMARIES;

export const CATEGORY_META: Record<
  StarterCategory,
  { label: string; icon: typeof Users; accentClass: string }
> = {
  team: {
    label: "Team",
    icon: Users,
    accentClass: "text-primary",
  },
  ops: {
    label: "Ops",
    icon: Cloud,
    accentClass: "text-sky-600 dark:text-sky-400",
  },
  data: {
    label: "Data",
    icon: BarChart3,
    accentClass: "text-emerald-600 dark:text-emerald-400",
  },
  agents: {
    label: "Agents",
    icon: Bot,
    accentClass: "text-violet-600 dark:text-violet-400",
  },
};

const CONNECTION_LABELS: Record<string, string> = {
  aws: "AWS OIDC (optional)",
  cloudflare: "Cloudflare (optional)",
  "workspace-calendar": "Google Calendar",
};

export function connectionLabel(name: string): string {
  return CONNECTION_LABELS[name] ?? `${name} connection`;
}

export async function installStarterTemplate(options: {
  templateRef: string;
  orgId: string;
  sessionId?: string | null;
  onInstalled?: (created: DatabaseMeta) => void;
  navigateToInspector: (databaseId: string) => void;
}): Promise<void> {
  const result = await launchStarterDatabase({
    slug: options.templateRef,
    sessionId: options.sessionId,
  });
  if (!result.ok) {
    toastManager.add({
      title: "Could not install starter",
      description: result.message,
      type: "error",
    });
    return;
  }
  const created = result.database;
  options.onInstalled?.(created);
  toastManager.add({
    title: `Installed "${created.name}"`,
    description: created.hasSite ? "Opening your live app…" : "Opening Database Inspector…",
    type: "success",
  });
  if (created.hasSite) {
    window.location.assign(
      created.siteUrl ??
        `/sites/${encodeURIComponent(options.orgId)}/${encodeURIComponent(created.id)}/`,
    );
    return;
  }
  options.navigateToInspector(created.id);
}
