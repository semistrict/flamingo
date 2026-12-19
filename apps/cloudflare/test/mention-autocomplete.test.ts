import { describe, expect, it, vi } from "vitest";
import { extractCommentMentions } from "../src/comments-shared.ts";

vi.mock("@/components/ui/textarea", () => ({ Textarea: () => null }));

import {
  applyMentionInsertion,
  buildMentionCandidates,
  deriveMentionHandle,
  detectActiveMention,
  filterMentionCandidates,
  type MentionCandidate,
} from "../src/components/inspector/mention-textarea.tsx";

describe("deriveMentionHandle", () => {
  it("prefers the normalized email local-part and matches server mention extraction", () => {
    const handle = deriveMentionHandle({
      userId: "usr_1",
      displayName: "Alice Johnson",
      email: "Alice.Smith+work@acme.co",
    });
    expect(handle).toBe("alice-smith-work");
    expect(extractCommentMentions(`Please check @${handle}`)).toEqual([handle]);
  });

  it("falls back to displayName when email is missing or unusable", () => {
    expect(
      deriveMentionHandle({
        userId: "usr_2",
        displayName: "Bob Van Der Berg",
        email: null,
      }),
    ).toBe("bob-van-der-berg");

    expect(
      deriveMentionHandle({
        userId: "usr_3",
        displayName: "Carol Danvers",
        email: "_underscore@acme.co",
      }),
    ).toBe("carol-danvers");

    expect(
      deriveMentionHandle({
        userId: "usr_4",
        displayName: "Dana",
        email: "@acme.co",
      }),
    ).toBe("dana");
  });

  it("falls back to userId when email and displayName produce no valid handle", () => {
    const handle = deriveMentionHandle({
      userId: "usr_abc123",
      displayName: "   !!!  ",
      email: null,
    });
    expect(handle).toBe("usr_abc123");
    expect(extractCommentMentions(`@${handle} hi`)).toEqual([handle]);
  });

  it("returns null when no valid handle can be derived", () => {
    expect(deriveMentionHandle({ userId: "", displayName: null, email: null })).toBeNull();
    expect(deriveMentionHandle({ userId: "___", displayName: "!!!", email: "@@@" })).toBeNull();
  });
});

describe("buildMentionCandidates", () => {
  it("disambiguates colliding email local-parts using distinct displayName slugs", () => {
    const candidates = buildMentionCandidates([
      { userId: "usr_a", displayName: "Alice Johnson", email: "alice@acme.co" },
      { userId: "usr_b", displayName: "Alice Smith", email: "alice@partner.io" },
      { userId: "usr_c", displayName: "Bob Lee", email: "bob@acme.co" },
    ]);
    expect(candidates.map((c) => ({ userId: c.userId, handle: c.handle }))).toEqual([
      { userId: "usr_a", handle: "alice-johnson" },
      { userId: "usr_b", handle: "alice-smith" },
      { userId: "usr_c", handle: "bob" },
    ]);
    expect(new Set(candidates.map((c) => c.handle)).size).toBe(3);
  });

  it("falls back to lowercase userId handles when secondary slugs collide or are reserved", () => {
    const sameName = buildMentionCandidates([
      { userId: "usr_Alice_1", displayName: "Alice", email: "alice@acme.co" },
      { userId: "usr_Alice_2", displayName: "Alice", email: "alice@partner.io" },
    ]);
    expect(sameName.map((c) => ({ userId: c.userId, handle: c.handle }))).toEqual([
      { userId: "usr_Alice_1", handle: "usr_alice_1" },
      { userId: "usr_Alice_2", handle: "usr_alice_2" },
    ]);
    expect(new Set(sameName.map((c) => c.handle)).size).toBe(2);
    for (const c of sameName) {
      expect(extractCommentMentions(`Ping @${c.handle}`)).toEqual([c.handle]);
    }

    const reservedSecondary = buildMentionCandidates([
      { userId: "usr_1", displayName: "Alice Johnson", email: "alice@acme.co" },
      { userId: "usr_2", displayName: "Alice Smith", email: "alice@partner.io" },
      { userId: "usr_3", displayName: "Other", email: "alice-johnson@acme.co" },
    ]);
    expect(reservedSecondary.map((c) => ({ userId: c.userId, handle: c.handle }))).toEqual([
      { userId: "usr_1", handle: "usr_1" },
      { userId: "usr_2", handle: "alice-smith" },
      { userId: "usr_3", handle: "alice-johnson" },
    ]);
    expect(new Set(reservedSecondary.map((c) => c.handle)).size).toBe(3);
  });

  it("deduplicates by userId without triggering a false collision", () => {
    const candidates = buildMentionCandidates([
      { userId: "usr_1", displayName: "Alice Johnson", email: "alice@acme.co" },
      { userId: "usr_1", displayName: "Alice Johnson", email: "alice@acme.co" },
    ]);
    expect(candidates).toEqual([
      {
        userId: "usr_1",
        handle: "alice",
        displayName: "Alice Johnson",
        email: "alice@acme.co",
      },
    ]);
  });
});

describe("detectActiveMention", () => {
  it("detects mentions at the start of input and right after @", () => {
    expect(detectActiveMention("@", 1)).toEqual({ start: 0, end: 1, query: "" });
    expect(detectActiveMention("@ali", 4)).toEqual({ start: 0, end: 4, query: "ali" });
  });

  it("detects mentions after whitespace, newlines, and opening parenthesis", () => {
    expect(detectActiveMention("Hey @ali", 8)).toEqual({ start: 4, end: 8, query: "ali" });
    expect(detectActiveMention("First line\n@bob", 15)).toEqual({
      start: 11,
      end: 15,
      query: "bob",
    });
    expect(detectActiveMention("cc (@carol", 10)).toEqual({
      start: 4,
      end: 10,
      query: "carol",
    });
    expect(detectActiveMention("Hey @alice.s", 12)).toEqual({
      start: 4,
      end: 12,
      query: "alice.s",
    });
  });

  it("ignores @ inside email addresses", () => {
    expect(detectActiveMention("alice@acme.co", 13)).toBeNull();
    expect(detectActiveMention("Reach alice@acme", 16)).toBeNull();
    expect(detectActiveMention("foo@bar", 7)).toBeNull();
  });

  it("handles mid-word vs mid-sentence cursors cleanly", () => {
    // Cursor sitting inside an existing handle word must not trigger a partial replacement.
    expect(detectActiveMention("Ping @alice about this", 8)).toBeNull();
    // Cursor at the end of @query before whitespace or punctuation triggers cleanly.
    expect(detectActiveMention("Ping @al about this", 8)).toEqual({
      start: 5,
      end: 8,
      query: "al",
    });
    expect(detectActiveMention("Ping @al.", 8)).toEqual({
      start: 5,
      end: 8,
      query: "al",
    });
    expect(detectActiveMention("Ping (@al)", 9)).toEqual({
      start: 6,
      end: 9,
      query: "al",
    });
  });

  it("returns null for out-of-range cursors or separated @ tokens", () => {
    expect(detectActiveMention("@ali", 0)).toBeNull();
    expect(detectActiveMention("@ali", -1)).toBeNull();
    expect(detectActiveMention("@ali", 10)).toBeNull();
    expect(detectActiveMention("Hey @ ali", 9)).toBeNull();
  });
});

describe("filterMentionCandidates", () => {
  const roster: MentionCandidate[] = [
    { userId: "usr_1", handle: "alice", displayName: "Alice Johnson", email: "alice@acme.co" },
    { userId: "usr_2", handle: "bob", displayName: "Bob Smith", email: "bob@acme.co" },
    { userId: "usr_3", handle: "malice", displayName: "Mallory Lee", email: "mlee@acme.co" },
    { userId: "usr_4", handle: "carol", displayName: "Carol Danvers", email: "captain@acme.co" },
    { userId: "usr_5", handle: "dave", displayName: "Dave Kim", email: "dave@acme.co" },
    { userId: "usr_6", handle: "erin", displayName: "Erin Wu", email: "erin@acme.co" },
    { userId: "usr_7", handle: "frank", displayName: "Frank Ng", email: "frank@acme.co" },
    // Duplicate userId should be ignored
    { userId: "usr_1", handle: "alice-dup", displayName: "Alice Dup", email: "dup@acme.co" },
  ];

  it("matches case-insensitively across handle, displayName, and email and ranks prefixes first", () => {
    expect(filterMentionCandidates(roster, "ALI").map((c) => c.userId)).toEqual([
      "usr_1",
      "usr_3",
    ]);
    expect(filterMentionCandidates(roster, "danvers").map((c) => c.userId)).toEqual(["usr_4"]);
    expect(filterMentionCandidates(roster, "captain@").map((c) => c.userId)).toEqual(["usr_4"]);
  });

  it("dedupes by userId and enforces the default limit of 6 and custom limits", () => {
    const allDefault = filterMentionCandidates(roster, "");
    expect(allDefault).toHaveLength(6);
    expect(new Set(allDefault.map((c) => c.userId)).size).toBe(6);

    expect(filterMentionCandidates(roster, "", 3)).toHaveLength(3);
    expect(filterMentionCandidates(roster, "", 0)).toEqual([]);
  });
});

describe("applyMentionInsertion", () => {
  it("replaces @query with @handle and trailing space and returns the new cursor offset", () => {
    const res = applyMentionInsertion("Hey @al", { start: 4, end: 7 }, "alice");
    expect(res).toEqual({
      nextValue: "Hey @alice ",
      nextCursor: 11,
    });
    expect(extractCommentMentions(res.nextValue)).toEqual(["alice"]);
  });

  it("works at the start of input and avoids doubling an existing trailing space", () => {
    expect(applyMentionInsertion("@bo", { start: 0, end: 3 }, "bob")).toEqual({
      nextValue: "@bob ",
      nextCursor: 5,
    });

    const mid = applyMentionInsertion("Ping @al please review", { start: 5, end: 8 }, "alice");
    expect(mid).toEqual({
      nextValue: "Ping @alice please review",
      nextCursor: 12,
    });
    expect(mid.nextValue.slice(0, mid.nextCursor)).toBe("Ping @alice ");
  });

  it("inserts a space before following non-whitespace punctuation and strips leading @", () => {
    const res = applyMentionInsertion("cc (@al)", { start: 4, end: 7 }, "@alice");
    expect(res).toEqual({
      nextValue: "cc (@alice )",
      nextCursor: 11,
    });
    expect(extractCommentMentions(res.nextValue)).toEqual(["alice"]);
  });
});
