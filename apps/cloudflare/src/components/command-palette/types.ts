import type { Database } from "lucide-react";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";

export const PENDING_CONSOLE_ACTION_KEY = "flamingo:pending-console-action";

export interface CommandPaletteProps {
  orgId?: string;
  currentDatabaseId?: string;
  databases?: ReadonlyArray<ConsoleDatabaseItem>;
  onCreateDatabase?: () => void;
  /** Optional external trigger button renderer or trigger className. */
  triggerClassName?: string;
  /** Compact mode for narrower headers (e.g. Inspector). */
  compactTrigger?: boolean;
}

export type CommandGroup = "Current Database" | "Databases" | "Views" | "Settings" | "Actions";

export interface PaletteItem {
  id: string;
  group: CommandGroup;
  label: string;
  subtitle?: string;
  keywords: string;
  icon: typeof Database;
  starred?: boolean;
  hasSite?: boolean;
  active?: boolean;
  onSelect: (opts: { shiftKey: boolean }) => void;
}

export interface PaletteRouteContext {
  databaseId?: string;
  activeTab?: string;
}

export interface PaletteSection {
  group: CommandGroup;
  entries: Array<{ item: PaletteItem; flatIndex: number }>;
}

export const GROUP_ORDER: ReadonlyArray<CommandGroup> = [
  "Current Database",
  "Databases",
  "Views",
  "Settings",
  "Actions",
];
