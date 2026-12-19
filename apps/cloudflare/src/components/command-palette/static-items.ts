import type { useNavigate } from "@tanstack/react-router";
import {
  Blocks,
  BookOpen,
  Bot,
  Building2,
  Clock,
  Database,
  Globe,
  History,
  Inbox,
  KeyRound,
  LayoutTemplate,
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
import type { ThemeAppearance } from "@flamingo/protocol";
import { setAppearancePreference } from "../appearance-toggle.tsx";
import { PENDING_CONSOLE_ACTION_KEY, type PaletteItem } from "./types.ts";

type NavigateFn = ReturnType<typeof useNavigate>;

export const CURRENT_DB_JUMPS: ReadonlyArray<{
  tab: "pages" | "comments" | "records" | "rules" | "bindings" | "checkpoints" | "logs";
  label: string;
  subtitle: string;
  keywords: string;
  icon: typeof Database;
}> = [
  {
    tab: "pages",
    label: "Pages",
    subtitle: "Hosted pages and live site files",
    keywords: "pages site html live hosted web",
    icon: Globe,
  },
  {
    tab: "comments",
    label: "Comments",
    subtitle: "Moderate comment threads and replies across hosted pages",
    keywords: "comments moderation threads replies feedback review",
    icon: MessageSquare,
  },
  {
    tab: "records",
    label: "Records",
    subtitle: "Browse and edit collections and documents",
    keywords: "records data collections documents table rows",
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
    subtitle: "Page console output and failed requests",
    keywords: "logs console errors debug requests output",
    icon: Terminal,
  },
];

export function buildViewItems(navigate: NavigateFn): PaletteItem[] {
  return [
    {
      id: "view:databases",
      group: "Views",
      label: "Databases",
      subtitle: "Recently opened and all databases in this workspace",
      keywords: "home databases sites workspace overview recently opened all",
      icon: Database,
      onSelect: () => void navigate({ to: "/" }),
    },
    {
      id: "view:starred",
      group: "Views",
      label: "Starred",
      subtitle: "Your pinned databases",
      keywords: "starred favorites pinned",
      icon: Star,
      onSelect: () => void navigate({ to: "/starred" }),
    },
    {
      id: "view:templates",
      group: "Views",
      label: "Templates",
      subtitle: "Starter apps and reusable organization templates",
      keywords: "templates starters gallery examples",
      icon: LayoutTemplate,
      onSelect: () => void navigate({ to: "/templates" }),
    },
    {
      id: "view:edited",
      group: "Views",
      label: "Recently Edited",
      subtitle: "Databases sorted by most recent edit",
      keywords: "recently edited modified changes sort",
      icon: PenLine,
      onSelect: () => void navigate({ to: "/", search: { sort: "edited" } }),
    },
    {
      id: "view:has-site",
      group: "Views",
      label: "Has Site",
      subtitle: "Filter databases that have a live hosted site",
      keywords: "sites hosted pages live web filter",
      icon: Globe,
      onSelect: () => void navigate({ to: "/", search: { filter: "site" } }),
    },
    {
      id: "view:mine",
      group: "Views",
      label: "Created by Me",
      subtitle: "Filter databases created by you",
      keywords: "mine created by me owner filter",
      icon: User,
      onSelect: () => void navigate({ to: "/", search: { filter: "mine" } }),
    },
    {
      id: "view:recent",
      group: "Views",
      label: "New (24h)",
      subtitle: "Filter databases created in the last 24 hours",
      keywords: "recent new 24h created filter",
      icon: Clock,
      onSelect: () => void navigate({ to: "/", search: { filter: "recent" } }),
    },
    {
      id: "view:inbox",
      group: "Views",
      label: "Inbox",
      subtitle: "Activity updates and notifications",
      keywords: "inbox notifications activity unread",
      icon: Inbox,
      onSelect: () => void navigate({ to: "/inbox" }),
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
      onSelect: () => void navigate({ to: "/settings/$section", params: { section: "general" } }),
    },
    {
      id: "settings:appearance",
      group: "Settings",
      label: "Settings — Appearance",
      subtitle: "Hosted page theme, colors, fonts, and guidelines",
      keywords: "settings appearance theme styling colors fonts",
      icon: Palette,
      onSelect: () =>
        void navigate({ to: "/settings/$section", params: { section: "appearance" } }),
    },
    {
      id: "settings:connections",
      group: "Settings",
      label: "Settings — Connections",
      subtitle: "External API connections and OAuth accounts",
      keywords: "settings connections oauth apis external",
      icon: Plug,
      onSelect: () =>
        void navigate({ to: "/settings/$section", params: { section: "connections" } }),
    },
    {
      id: "settings:agents",
      group: "Settings",
      label: "Settings — Agents",
      subtitle: "Manage AI agent clients and access tokens",
      keywords: "settings agents mcp oauth clients",
      icon: Bot,
      onSelect: () => void navigate({ to: "/settings/$section", params: { section: "agents" } }),
    },
    {
      id: "settings:keys",
      group: "Settings",
      label: "Settings — API Keys",
      subtitle: "Personal and service API keys",
      keywords: "settings api keys tokens credentials",
      icon: KeyRound,
      onSelect: () => void navigate({ to: "/settings/$section", params: { section: "keys" } }),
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
      label: "Create New Database",
      subtitle: "Provision a fresh database in this organization",
      keywords: "create new database add provision",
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
        void navigate({ to: "/" });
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
