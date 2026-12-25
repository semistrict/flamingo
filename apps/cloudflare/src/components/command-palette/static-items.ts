import type { useNavigate } from "@tanstack/react-router";
import {
  Blocks,
  BookOpen,
  Bot,
  Building2,
  Clock,
  Database,
  GitBranch,
  Globe,
  History,
  Inbox,
  KeyRound,
  MessageSquare,
  Monitor,
  Moon,
  Palette,
  PenLine,
  Plug,
  Plus,
  ShieldCheck,
  Star,
  Sun,
  Terminal,
  User,
} from "lucide-react";
import type { InspectorTab, ThemeAppearance } from "@flamingo/protocol";
import { setAppearancePreference } from "../appearance-toggle.tsx";
import { PENDING_CONSOLE_ACTION_KEY, type PaletteItem } from "./types.ts";

type NavigateFn = ReturnType<typeof useNavigate>;

export const CURRENT_DB_JUMPS: ReadonlyArray<{
  tab: InspectorTab;
  label: string;
  subtitle: string;
  keywords: string;
  icon: typeof Database;
}> = [
  {
    tab: "source",
    label: "Source",
    subtitle: "Files, commits, and what each commit changed",
    keywords: "source git repository code files tree commits log history diff branches tags",
    icon: GitBranch,
  },
  {
    tab: "comments",
    label: "Comments",
    subtitle: "Moderate comment threads and replies on this site",
    keywords: "comments moderation threads replies feedback review",
    icon: MessageSquare,
  },
  {
    tab: "records",
    label: "Database",
    subtitle: "Browse and edit collections and records in this site's database",
    keywords: "database records data collections documents table rows",
    icon: Database,
  },
  {
    tab: "rules",
    label: "Rules",
    subtitle: "Security Rules editor and permissions",
    keywords: "rules security permissions auth policies",
    icon: ShieldCheck,
  },
  {
    tab: "bindings",
    label: "Bindings & Code Runner",
    subtitle: "Stored bindings and sandboxed code runner",
    keywords: "bindings code runner execute scripts modules",
    icon: Blocks,
  },
  {
    tab: "checkpoints",
    label: "Checkpoints",
    subtitle: "Snapshots and point-in-time rollback",
    keywords: "checkpoints snapshots backups restore rollback pitr",
    icon: History,
  },
  {
    tab: "logs",
    label: "Logs",
    subtitle: "Console output, failed requests, deploys and other changes",
    keywords: "logs console errors debug requests output audit log changes deploys history",
    icon: Terminal,
  },
];

export function buildViewItems(navigate: NavigateFn): PaletteItem[] {
  return [
    {
      id: "view:databases",
      group: "Views",
      label: "Sites",
      subtitle: "Recently opened and all sites in this workspace",
      keywords: "home sites workspace overview recently opened all",
      icon: Database,
      onSelect: () => void navigate({ to: "/console" }),
    },
    {
      id: "view:starred",
      group: "Views",
      label: "Starred",
      subtitle: "Your pinned sites",
      keywords: "starred favorites pinned",
      icon: Star,
      onSelect: () => void navigate({ to: "/console/starred" }),
    },
    {
      id: "view:edited",
      group: "Views",
      label: "Recently Edited",
      subtitle: "Sites sorted by most recent edit",
      keywords: "recently edited modified changes sort",
      icon: PenLine,
      onSelect: () => void navigate({ to: "/console", search: { sort: "edited" } }),
    },
    {
      id: "view:has-site",
      group: "Views",
      label: "Has Live Site",
      subtitle: "Filter sites that have a published deployment",
      keywords: "sites hosted live web filter",
      icon: Globe,
      onSelect: () => void navigate({ to: "/console", search: { filter: "site" } }),
    },
    {
      id: "view:mine",
      group: "Views",
      label: "Created by Me",
      subtitle: "Filter sites created by you",
      keywords: "mine created by me owner filter",
      icon: User,
      onSelect: () => void navigate({ to: "/console", search: { filter: "mine" } }),
    },
    {
      id: "view:recent",
      group: "Views",
      label: "New (24h)",
      subtitle: "Filter sites created in the last 24 hours",
      keywords: "recent new 24h created filter",
      icon: Clock,
      onSelect: () => void navigate({ to: "/console", search: { filter: "recent" } }),
    },
    {
      id: "view:inbox",
      group: "Views",
      label: "Inbox",
      subtitle: "Activity updates and notifications",
      keywords: "inbox notifications activity unread",
      icon: Inbox,
      onSelect: () => void navigate({ to: "/console/inbox" }),
    },
    {
      id: "view:docs",
      group: "Views",
      label: "Docs",
      subtitle: "Guides, SDK, Security Rules, and API reference",
      keywords: "docs documentation guides help reference",
      icon: BookOpen,
      onSelect: () => void navigate({ to: "/docs" }),
    },
  ];
}

export function buildSettingsItems(navigate: NavigateFn): PaletteItem[] {
  return [
    {
      id: "settings:general",
      group: "Settings",
      label: "Settings — General",
      subtitle: "Organization profile, members, and invitations",
      keywords: "settings general organization members org",
      icon: Building2,
      onSelect: () => void navigate({ to: "/console/settings/$section", params: { section: "general" } }),
    },
    {
      id: "settings:appearance",
      group: "Settings",
      label: "Settings — Appearance",
      subtitle: "Hosted page theme, colors, fonts, and guidelines",
      keywords: "settings appearance theme styling colors fonts",
      icon: Palette,
      onSelect: () =>
        void navigate({ to: "/console/settings/$section", params: { section: "appearance" } }),
    },
    {
      id: "settings:connections",
      group: "Settings",
      label: "Settings — Connections",
      subtitle: "External API connections and OAuth accounts",
      keywords: "settings connections oauth apis external",
      icon: Plug,
      onSelect: () =>
        void navigate({ to: "/console/settings/$section", params: { section: "connections" } }),
    },
    {
      id: "settings:agents",
      group: "Settings",
      label: "Settings — Agents",
      subtitle: "Manage AI agent clients and access tokens",
      keywords: "settings agents mcp oauth clients",
      icon: Bot,
      onSelect: () => void navigate({ to: "/console/settings/$section", params: { section: "agents" } }),
    },
    {
      id: "settings:keys",
      group: "Settings",
      label: "Settings — API Keys",
      subtitle: "Personal and service API keys",
      keywords: "settings api keys tokens credentials",
      icon: KeyRound,
      onSelect: () => void navigate({ to: "/console/settings/$section", params: { section: "keys" } }),
    },
  ];
}

export function buildActionItems({
  appearance,
  navigate,
  onCreateDatabase,
}: {
  appearance: ThemeAppearance;
  navigate: NavigateFn;
  onCreateDatabase?: () => void;
}): PaletteItem[] {
  const appearanceActions: Array<{ value: ThemeAppearance; label: string; icon: typeof Sun }> = [
    { value: "light", label: "Switch Appearance: Light", icon: Sun },
    { value: "dark", label: "Switch Appearance: Dark", icon: Moon },
    { value: "system", label: "Switch Appearance: System", icon: Monitor },
  ];

  return [
    {
      id: "action:create-db",
      group: "Actions",
      label: "Create New Site",
      subtitle: "Provision a fresh site in this organization",
      keywords: "create new site add provision",
      icon: Plus,
      onSelect: () => {
        if (onCreateDatabase) {
          onCreateDatabase();
          return;
        }
        try {
          window.sessionStorage.setItem(PENDING_CONSOLE_ACTION_KEY, "create-database");
        } catch {
          // Ignore storage errors.
        }
        void navigate({ to: "/console" });
      },
    },
    ...appearanceActions.map((mode) => ({
      id: `action:appearance:${mode.value}`,
      group: "Actions" as const,
      label: mode.label,
      subtitle:
        appearance === mode.value ? "Currently active" : "Syncs across Console and Hosted Sites",
      keywords: `appearance theme color mode ${mode.value} light dark system`,
      icon: mode.icon,
      active: appearance === mode.value,
      onSelect: () => setAppearancePreference(mode.value),
    })),
  ];
}
