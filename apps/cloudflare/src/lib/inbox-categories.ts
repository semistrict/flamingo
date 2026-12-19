import { INBOX_EVENT_KINDS, type InboxEventKind } from "@flamingo/protocol";

export const INBOX_CATEGORIES = ["all", "comments", "sites", "data", "access"] as const;
export type InboxCategory = (typeof INBOX_CATEGORIES)[number];

export interface InboxCategoryOption {
  value: InboxCategory;
  label: string;
}

export const INBOX_CATEGORY_OPTIONS: readonly InboxCategoryOption[] = [
  { value: "all", label: "All activity" },
  { value: "comments", label: "Comments & Mentions" },
  { value: "sites", label: "Sites & Pages" },
  { value: "data", label: "Data & Rules" },
  { value: "access", label: "Access & Integrations" },
];

export type SpecificInboxCategory = Exclude<InboxCategory, "all">;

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
    case "role.set":
    case "apis.install":
    case "apis.remove":
    case "bindings.install":
    case "bindings.remove":
    case "connection.manage":
    case "session.start":
    case "notification":
      return "access";
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

const KINDS_BY_CATEGORY: Record<SpecificInboxCategory, readonly InboxEventKind[]> = {
  comments: INBOX_EVENT_KINDS.filter((kind) => inboxEventCategory(kind) === "comments"),
  sites: INBOX_EVENT_KINDS.filter((kind) => inboxEventCategory(kind) === "sites"),
  data: INBOX_EVENT_KINDS.filter((kind) => inboxEventCategory(kind) === "data"),
  access: INBOX_EVENT_KINDS.filter((kind) => inboxEventCategory(kind) === "access"),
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
