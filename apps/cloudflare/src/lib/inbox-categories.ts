import { INBOX_EVENT_KINDS, type InboxEventKind } from "@flamingo/protocol";

export const INBOX_CATEGORIES = [
  "all",
  "comments",
  "access",
  "notifications",
  "data",
  "sites",
] as const;
export type InboxCategory = (typeof INBOX_CATEGORIES)[number];

export interface InboxCategoryOption {
  value: InboxCategory;
  label: string;
}

export const INBOX_CATEGORY_OPTIONS: readonly InboxCategoryOption[] = [
  { value: "all", label: "All notifications" },
  { value: "comments", label: "Comments & Mentions" },
  { value: "access", label: "Access & Approvals" },
  { value: "notifications", label: "Notifications" },
  { value: "data", label: "Database & Rollbacks" },
  { value: "sites", label: "Sites & Pages" },
];

export type SpecificInboxCategory = Exclude<InboxCategory, "all">;

const PRIMARY_INBOX_CATEGORIES: ReadonlySet<InboxCategory> = new Set([
  "all",
  "comments",
  "access",
  "notifications",
]);

export function inboxEventCategory(kind: InboxEventKind): SpecificInboxCategory {
  switch (kind) {
    case "comment.mention":
    case "comment.reply":
    case "comment.create":
    case "comment.resolve":
      return "comments";
    case "pages.publish":
    case "pages.delete":
      return "sites";
    case "database.create":
    case "database.clone":
    case "database.rename":
    case "database.move":
    case "database.delete":
    case "records.write":
    case "rules.apply":
    case "checkpoint.create":
    case "checkpoint.rollback":
      return "data";
    case "notification":
      return "notifications";
    case "role.set":
    case "apis.install":
    case "apis.remove":
    case "bindings.install":
    case "bindings.remove":
    case "connection.manage":
    case "session.start":
      return "access";
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

const KINDS_BY_CATEGORY: Record<SpecificInboxCategory, readonly InboxEventKind[]> = {
  comments: INBOX_EVENT_KINDS.filter((kind) => inboxEventCategory(kind) === "comments"),
  access: INBOX_EVENT_KINDS.filter((kind) => inboxEventCategory(kind) === "access"),
  notifications: INBOX_EVENT_KINDS.filter((kind) => inboxEventCategory(kind) === "notifications"),
  data: INBOX_EVENT_KINDS.filter((kind) => inboxEventCategory(kind) === "data"),
  sites: INBOX_EVENT_KINDS.filter((kind) => inboxEventCategory(kind) === "sites"),
};

export function kindsForInboxCategory(category: InboxCategory): InboxEventKind[] | undefined {
  if (category === "all") return undefined;
  return [...KINDS_BY_CATEGORY[category]];
}

export function matchesInboxCategory(kind: InboxEventKind, category: InboxCategory): boolean {
  if (category === "all") return true;
  return inboxEventCategory(kind) === category;
}

export function unreadCountForInboxCategory(
  unreadByKind: Partial<Record<InboxEventKind, number>> | null | undefined,
  category: InboxCategory,
): number {
  if (!unreadByKind) return 0;
  const kinds = category === "all" ? INBOX_EVENT_KINDS : KINDS_BY_CATEGORY[category];
  let total = 0;
  for (const kind of kinds) {
    const count = unreadByKind[kind];
    if (typeof count === "number" && Number.isFinite(count) && count > 0) {
      total += count;
    }
  }
  return total;
}

/**
 * Return the category filter options to display in the Inbox UI.
 *
 * Primary human-worthy categories (`all`, `comments`, `access`, `notifications`) are always
 * visible. Legacy / rare categories (`data`, `sites`) only appear when matching historical
 * or destructive events are present in the loaded list, have unread counts, or are actively selected.
 */
export function visibleInboxCategoryOptions(params?: {
  events?: readonly { kind: InboxEventKind }[];
  unreadByKind?: Partial<Record<InboxEventKind, number>> | null;
  activeCategory?: InboxCategory;
}): InboxCategoryOption[] {
  const presentCategories = new Set<SpecificInboxCategory>();
  for (const event of params?.events ?? []) {
    presentCategories.add(inboxEventCategory(event.kind));
  }
  const activeCategory = params?.activeCategory;
  const unreadByKind = params?.unreadByKind;

  return INBOX_CATEGORY_OPTIONS.filter((opt) => {
    if (PRIMARY_INBOX_CATEGORIES.has(opt.value)) return true;
    if (opt.value === activeCategory) return true;
    if (opt.value !== "all" && presentCategories.has(opt.value)) return true;
    return unreadCountForInboxCategory(unreadByKind, opt.value) > 0;
  });
}
