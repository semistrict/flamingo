import { describe, expect, it } from "vitest";
import {
  appendSlugSuffix,
  isReservedSubdomain,
  isValidSlug,
  MAX_SLUG_LENGTH,
  RESERVED_SUBDOMAINS,
  SlugSchema,
  slugifyName,
} from "./slugs.ts";

describe("slug primitives", () => {
  it("normalizes arbitrary names into valid lowercase DNS-safe slugs", () => {
    expect(slugifyName("Issue Tracker")).toBe("issue-tracker");
    expect(slugifyName("  Café & Über App!!  ")).toBe("cafe-uber-app");
    expect(slugifyName("Q4_2026 / Roadmap")).toBe("q4-2026-roadmap");
    expect(slugifyName("___---___")).toBe("site");
    expect(slugifyName("🎉🚀")).toBe("site");

    const veryLong = slugifyName("a".repeat(80));
    expect(veryLong.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(isValidSlug(veryLong)).toBe(true);

    const hyphenAtBoundary = slugifyName(`${"a".repeat(47)} bbb`);
    expect(hyphenAtBoundary.endsWith("-")).toBe(false);
    expect(isValidSlug(hyphenAtBoundary)).toBe(true);
  });

  it("allows generic company, team, and retired Console top-level words", () => {
    for (const word of [
      "alpha",
      "beta",
      "acme",
      "gamma",
      "portal",
      "tracker",
      "settings",
      "templates",
      "inbox",
      "databases",
      "folders",
      "starred",
    ]) {
      expect(RESERVED_SUBDOMAINS.has(word)).toBe(false);
      expect(isReservedSubdomain(word)).toBe(false);
      expect(isValidSlug(word)).toBe(true);
      expect(SlugSchema.safeParse(word).success).toBe(true);
    }
  });

  it("reserves infrastructure, auth, system route prefixes, and punycode labels", () => {
    const reserved = [
      "www",
      "api",
      "app",
      "auth",
      "cdn",
      "docs",
      "device",
      "privacy",
      "mail",
      "status",
      "admin",
      "console",
      "sites",
      "static",
      "assets",
      "billing",
      "support",
      "help",
      "staging",
      "dev",
      "prod",
      "test",
      "localhost",
      "bouncer",
      "oauth",
      "rpc",
      "mcp",
      "ws",
      "s",
      "v1",
      "sandbox",
      "secrets",
      "xn--bcher-kva",
    ];
    for (const name of reserved) {
      expect(isReservedSubdomain(name), `expected '${name}' to be reserved`).toBe(true);
      expect(isValidSlug(name), `expected '${name}' to be rejected`).toBe(false);
      expect(SlugSchema.safeParse(name).success).toBe(false);
      const safe = slugifyName(name);
      expect(isValidSlug(safe)).toBe(true);
      expect(isReservedSubdomain(safe)).toBe(false);
    }
  });

  it("enforces format rules and suffix truncation", () => {
    expect(isValidSlug("x")).toBe(true);
    expect(isValidSlug("acme-corp-1")).toBe(true);
    expect(isValidSlug("My-App")).toBe(false);
    expect(isValidSlug("-leading")).toBe(false);
    expect(isValidSlug("trailing-")).toBe(false);
    expect(isValidSlug("has_underscore")).toBe(false);
    expect(isValidSlug("has.dot")).toBe(false);
    expect(isValidSlug("a".repeat(MAX_SLUG_LENGTH + 1))).toBe(false);

    const suffixed = appendSlugSuffix("a".repeat(MAX_SLUG_LENGTH), 42);
    expect(suffixed.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(suffixed.endsWith("-42")).toBe(true);
    expect(isValidSlug(suffixed)).toBe(true);
  });
});
