import { describe, expect, it } from "vitest";
import { INBOX_EVENT_KINDS, type InboxEventKind } from "@flamingo/protocol";
import {
  INBOX_CATEGORIES,
  INBOX_CATEGORY_OPTIONS,
  matchesInboxCategory,
  type SpecificInboxCategory,
} from "../src/lib/inbox-categories.ts";

const SPECIFIC_CATEGORIES = INBOX_CATEGORIES.filter(
  (category): category is SpecificInboxCategory => category !== "all",
);

const EXPECTED_BY_CATEGORY: Record<SpecificInboxCategory, readonly InboxEventKind[]> = {
  comments: ["comment.mention", "comment.reply", "comment.create", "comment.resolve"],
  sites: ["pages.publish", "pages.delete"],
  data: [
    "database.create",
    "database.clone",
    "database.rename",
    "database.move",
    "database.delete",
    "records.write",
    "rules.apply",
    "checkpoint.create",
    "checkpoint.rollback",
  ],
  access: [
    "role.set",
    "apis.install",
    "apis.remove",
    "bindings.install",
    "bindings.remove",
    "connection.manage",
    "session.start",
    "notification",
  ],
};

describe("inbox-categories", () => {
  it("exposes ordered categories and matching select options", () => {
    expect(INBOX_CATEGORIES).toEqual(["all", "comments", "sites", "data", "access"]);
    expect(INBOX_CATEGORY_OPTIONS).toEqual([
      { value: "all", label: "All activity" },
      { value: "comments", label: "Comments & Mentions" },
      { value: "sites", label: "Sites & Pages" },
      { value: "data", label: "Data & Rules" },
      { value: "access", label: "Access & Integrations" },
    ]);
  });

  it("matches every INBOX_EVENT_KINDS entry under 'all' and exactly one specific category", () => {
    for (const kind of INBOX_EVENT_KINDS) {
      expect(matchesInboxCategory(kind, "all"), `${kind} should match 'all'`).toBe(true);

      const matched = SPECIFIC_CATEGORIES.filter((category) =>
        matchesInboxCategory(kind, category),
      );
      expect(
        matched,
        `${kind} should match exactly one specific category, matched: ${matched.join(", ")}`,
      ).toHaveLength(1);
    }
  });

  it("classifies every event kind into its expected category with no overlaps or omissions", () => {
    const seen = new Set<InboxEventKind>();

    for (const category of SPECIFIC_CATEGORIES) {
      for (const kind of EXPECTED_BY_CATEGORY[category]) {
        expect(seen.has(kind), `duplicate expected kind ${kind}`).toBe(false);
        seen.add(kind);
        expect(
          matchesInboxCategory(kind, category),
          `${kind} should match ${category}`,
        ).toBe(true);
      }

      const actualKinds = INBOX_EVENT_KINDS.filter((kind) => matchesInboxCategory(kind, category));
      expect(new Set(actualKinds)).toEqual(new Set(EXPECTED_BY_CATEGORY[category]));
    }

    expect(seen.size).toBe(INBOX_EVENT_KINDS.length);
  });
});
