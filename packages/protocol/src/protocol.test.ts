import { describe, expect, it } from "vitest";
import {
  createId,
  DatabaseNameSchema,
  defaultCloneName,
  DatabaseProjectManifestSchema,
  FlamingoError,
  formatApiKey,
  googleFontsUrlForTheme,
  matchPathTemplate,
  monotonicIdFactory,
  OrgThemeInputSchema,
  parseApiKey,
  parseCollectionPath,
  parseDocumentPath,
  parseJsonc,
  renderShellThemeHeadMarkup,
  renderSiteThemeCss,
  renderSiteThemeHeadMarkup,
  resolveOrgTheme,
  resolveShellBackgroundCss,
  SANDBOX_URL_IN_TEXT,
  stripSandboxUrls,
} from "./index.ts";

describe("@flamingo/protocol", () => {
  it("generates prefixed time-sortable IDs", () => {
    const a = createId("org", 1_700_000_000_000);
    const b = createId("org", 1_700_000_001_000);
    expect(a.startsWith("org_")).toBe(true);
    expect(b.startsWith("org_")).toBe(true);
    expect(a < b).toBe(true);
  });

  it("generates IDs that keep creation order within one millisecond", () => {
    const nextId = monotonicIdFactory("audit");
    const sameMs = Array.from({ length: 500 }, () => nextId(1_700_000_000_000));
    expect(new Set(sameMs).size).toBe(500);
    expect([...sameMs].sort()).toEqual(sameMs);
    // A later millisecond still sorts after every ID of the earlier one.
    const later = nextId(1_700_000_000_001);
    expect(sameMs.every((id) => id < later)).toBe(true);
    expect(later.startsWith("aud_")).toBe(true);
  });

  it("names clones after their source, within the database name limit", () => {
    expect(defaultCloneName("billing")).toBe("billing (copy)");
    const long = defaultCloneName("x".repeat(64));
    expect([long.length, long.endsWith(" (copy)"), DatabaseNameSchema.safeParse(long).success]).toEqual([64, true, true]);
  });

  it("formats and parses prefix-routed API keys", () => {
    const orgId = createId("org");
    const keyId = createId("key");
    const secret = "0123456789abcdef0123456789abcdef";
    const key = formatApiKey(orgId, keyId, secret);
    expect(parseApiKey(key)).toEqual({ orgId, keyId, secret, raw: key });
    // Org ids derived from Bouncer identities keep their original `tnt_` prefix.
    const derivedOrgId = "tnt_0123456789abcdef0123";
    const derivedKey = formatApiKey(derivedOrgId, keyId, secret);
    expect(parseApiKey(derivedKey)).toEqual({ orgId: derivedOrgId, keyId, secret, raw: derivedKey });
    expect(parseApiKey("invalid")).toBeNull();
  });

  it("parses nested collection/document paths and templates", () => {
    const col = parseCollectionPath("/users/usr_1/posts/");
    expect(col).toEqual({
      collectionPath: "users/usr_1/posts",
      collectionName: "posts",
      segments: ["users", "usr_1", "posts"],
    });

    const doc = parseDocumentPath("users/usr_1/posts/rec_1");
    expect(doc).toEqual({
      documentPath: "users/usr_1/posts/rec_1",
      collectionPath: "users/usr_1/posts",
      collectionName: "posts",
      id: "rec_1",
      segments: ["users", "usr_1", "posts", "rec_1"],
    });

    expect(
      matchPathTemplate("sessions/{sessionId}/messages/{msgId}", "sessions/ses_1/messages/rec_9"),
    ).toEqual({ sessionId: "ses_1", msgId: "rec_9" });

    expect(() => parseCollectionPath("users/usr_1")).toThrow(FlamingoError);
    expect(() => parseDocumentPath("_internal/x")).toThrow(FlamingoError);
    expect(parseDocumentPath("_sessions/ses_1", { allowSystem: true }).collectionName).toBe(
      "_sessions",
    );
    // #16587: document IDs allow dots for natural keys (e.g. semver release tags), but never '.' or '..'
    expect(parseDocumentPath("releases/v0.13.142").id).toBe("v0.13.142");
    expect(() => parseDocumentPath("releases/.")).toThrow(FlamingoError);
    expect(() => parseDocumentPath("releases/..")).toThrow(FlamingoError);
    expect(() => parseDocumentPath("releases/bad:id")).toThrow(FlamingoError);
  });

  it("supports namespaced collections and reserves the flamingo: namespace for built-ins", () => {
    expect(parseDocumentPath("crm:contacts/c1/crm:notes/n1")).toEqual({
      documentPath: "crm:contacts/c1/crm:notes/n1",
      collectionPath: "crm:contacts/c1/crm:notes",
      collectionName: "crm:notes",
      id: "n1",
      segments: ["crm:contacts", "c1", "crm:notes", "n1"],
    });
    expect(parseDocumentPath("flamingo:pages/pg_1")).toEqual({
      documentPath: "flamingo:pages/pg_1",
      collectionPath: "flamingo:pages",
      collectionName: "flamingo:pages",
      id: "pg_1",
      segments: ["flamingo:pages", "pg_1"],
    });
    expect(() => parseCollectionPath("flamingo:secrets")).toThrow(
      "The 'flamingo:' namespace is reserved for built-in top-level collections (flamingo:pages, flamingo:apis, flamingo:bindings).",
    );
    expect(() => parseCollectionPath("users/u1/flamingo:pages")).toThrow(
      "The 'flamingo:' namespace is reserved for built-in top-level collections (flamingo:pages, flamingo:apis, flamingo:bindings).",
    );
    expect(parseCollectionPath("flamingo:apis").collectionPath).toBe("flamingo:apis");
    expect(parseCollectionPath("ext:comments").collectionPath).toBe("ext:comments");
    expect(parseDocumentPath("ext:comments/thr_1/replies/rep_1").collectionPath).toBe(
      "ext:comments/thr_1/replies",
    );
    expect(() => parseCollectionPath("crm:")).toThrow("Invalid collection segment 'crm:'");
    expect(() => parseCollectionPath("a:b:c")).toThrow("Invalid collection segment 'a:b:c'");
    expect(() => parseDocumentPath("posts/a:b")).toThrow("Invalid document ID 'a:b'");
  });

  it("produces canonical self-healing error envelopes", () => {
    const err = new FlamingoError("RULE_DENIED", "Write denied", {
      details: { failedExpr: "resource.ownerId == auth.uid" },
    });
    expect(err.status).toBe(403);
    expect(err.toEnvelope()).toEqual({
      error: {
        code: "RULE_DENIED",
        message: "Write denied",
        retryable: false,
        details: { failedExpr: "resource.ownerId == auth.uid" },
        hint: "Call rules_inspect({ action: 'test', ... }) with the current auth and record to verify permissions.",
      },
    });
  });

  it("exposes the HTML preview palette in both site appearances", () => {
    const tokens = `
      --accent --accent-foreground --accent-surface --accent-surface-foreground --background --border
      --card --card-foreground --chart-1 --chart-2 --chart-3 --chart-4
      --chart-5 --chart-6 --code-background --code-foreground --destructive --destructive-foreground
      --destructive-surface --font-mono --font-sans --foreground --info --info-foreground
      --input --muted --muted-foreground --popover --popover-foreground --primary
      --primary-foreground --radius --ring --secondary --secondary-foreground --success
      --success-foreground --warning --warning-foreground --warning-surface
    `.trim().split(/\s+/);
    const { variables } = resolveOrgTheme(null);
    const markup = renderSiteThemeHeadMarkup(null);
    for (const token of tokens) {
      expect(variables.light[token]).toBeTruthy();
      expect(variables.dark[token]).toBeTruthy();
      expect(markup).toContain(token + ":");
    }
    expect(variables.dark["--success-surface"]).toContain("var(--success)");
  });

  it("resolves default Flamingo theme, merges org overrides, and validates unsafe CSS", () => {
    const def = resolveOrgTheme(null);
    expect(def.customized).toBe(false);
    expect(def.appearance).toBe("system");
    expect(def.variables.dark["--primary"]).toBe("oklch(0.69 0.21 355)");
    const defaultHead = renderSiteThemeHeadMarkup(null);
    expect(defaultHead).toContain('<style id="flamingo-theme">:where(:root){color-scheme:dark;');
    expect(defaultHead).toContain(":where(html){box-sizing:border-box;background:var(--background);");
    expect(defaultHead).toContain(":where(body){margin:0;background:transparent;color:var(--foreground)}");
    expect(defaultHead).toContain("@media (prefers-color-scheme: light)");
    expect(defaultHead).toContain(':where(:root[data-flamingo-appearance="light"])');
    expect(defaultHead).toContain(':where(:root[data-flamingo-appearance="dark"])');
    expect(def.guide).toContain("transparent");
    expect(def.guide).toContain("height: 100%");
    expect(renderSiteThemeHeadMarkup(null, "none")).toBe("");
    expect(resolveShellBackgroundCss(null, "none")).toEqual({ background: "#fff" });

    const custom = {
      theme: OrgThemeInputSchema.parse({
        appearance: "system",
        colors: { primary: "#2563eb" },
        lightColors: { background: "#ffffff" },
        fonts: {
          sans: '"Plus Jakarta Sans", sans-serif',
          googleFonts: ["Plus Jakarta Sans:wght@400;700"],
        },
        radius: "8px",
        customCss: ".acme-badge { font-weight: 700; }",
        guidelines: "Use tabular numerals for KPI tables.",
      }),
      version: 3,
      updatedAt: "2026-12-06T00:00:00.000Z",
      updatedBy: "usr_admin",
    };

    const resolved = resolveOrgTheme(custom);
    expect(resolved.customized).toBe(true);
    expect(resolved.variables.dark["--primary"]).toBe("#2563eb");
    expect(resolved.variables.dark["--ring"]).toBe("#2563eb");
    expect(resolved.variables.dark["--chart-1"]).toBe("#2563eb");
    expect(resolved.variables.light["--background"]).toBe("#ffffff");
    expect(resolved.variables.dark["--radius"]).toBe("8px");
    expect(resolved.fontsUrl).toBe("/fonts/css2?family=Plus+Jakarta+Sans:wght@400;700&display=swap");
    expect(googleFontsUrlForTheme(custom.theme)).toBe(resolved.fontsUrl);

    const headMarkup = renderSiteThemeHeadMarkup(custom, "inherit");
    expect(headMarkup).toContain('<link rel="stylesheet" href="/fonts/css2?family=Plus+Jakarta+Sans:wght@400;700&display=swap">');
    expect(headMarkup).toContain("@media (prefers-color-scheme: light)");
    expect(headMarkup).toContain(".acme-badge { font-weight: 700; }");

    // Outer shell gets the org's CSS variables + Google Fonts without executing untrusted page customCss.
    const shellMarkup = renderShellThemeHeadMarkup(custom, "inherit");
    expect(shellMarkup).toContain('<link rel="stylesheet" href="/fonts/css2?family=Plus+Jakarta+Sans:wght@400;700&display=swap">');
    expect(shellMarkup).toContain('<style id="flamingo-shell-theme">:where(:root){color-scheme:dark;');
    expect(shellMarkup).toContain("--primary:#2563eb;");
    expect(shellMarkup).toContain("--radius:8px;");
    expect(shellMarkup).toContain("@media (prefers-color-scheme: light)");
    expect(shellMarkup).not.toContain(".acme-badge");
    expect(renderShellThemeHeadMarkup(custom, "flamingo")).not.toContain("#2563eb");

    // #16595 & #16596: /npm/<pkg>@<ver>/<file>.css token stylesheets and customCss :root vars beat
    // zero-specificity :where(...) defaults in both site and shell, while rejecting non-/npm/ paths.
    const tokenSheetTheme = {
      theme: OrgThemeInputSchema.parse({
        appearance: "system",
        stylesheets: ["/npm/@langchain/macaw@1.2.3/tokens.css"],
        customCss: ":root { --primary: #0ea5e9; }\n.only-in-page { color: red; }",
      }),
      version: 4,
      updatedAt: "2026-12-06T00:00:00.000Z",
      updatedBy: "usr_admin",
    };
    const tokenSiteHead = renderSiteThemeHeadMarkup(tokenSheetTheme, "inherit");
    expect(tokenSiteHead).toContain('<link rel="stylesheet" href="/npm/@langchain/macaw@1.2.3/tokens.css">');
    expect(tokenSiteHead).not.toContain(':root[data-flamingo-appearance="dark"]{color-scheme:dark;');
    expect(tokenSiteHead).toContain(':where(:root[data-flamingo-appearance="dark"]){color-scheme:dark;');
    const tokenShellHead = renderShellThemeHeadMarkup(tokenSheetTheme, "inherit");
    expect(tokenShellHead).toContain('<link rel="stylesheet" href="/npm/@langchain/macaw@1.2.3/tokens.css">');
    expect(tokenShellHead).toContain("--primary:#0ea5e9;");
    expect(tokenShellHead).not.toContain(".only-in-page");
    expect(OrgThemeInputSchema.safeParse({ stylesheets: ["https://evil.test/tokens.css"] }).success).toBe(false);
    expect(OrgThemeInputSchema.safeParse({ stylesheets: ["/npm/pkg/tokens.css"] }).success).toBe(false);
    expect(OrgThemeInputSchema.safeParse({ stylesheets: ["/npm/pkg@1.0.0/../evil.css"] }).success).toBe(false);
    expect(OrgThemeInputSchema.safeParse({ stylesheets: ["/npm/pkg@1.0.0/index.js"] }).success).toBe(false);

    // Pinning a page to Flamingo defaults ignores org overrides.
    const pinnedCss = renderSiteThemeCss(custom, "flamingo");
    expect(pinnedCss).not.toContain("#2563eb");
    expect(pinnedCss).toContain("oklch(0.69 0.21 355)");

    // Reject CSS injection / external imports / style tag breakout.
    expect(OrgThemeInputSchema.safeParse({ colors: { primary: "red; } body { display: none" } }).success).toBe(false);
    expect(OrgThemeInputSchema.safeParse({ customCss: "</style><script>alert(1)</script>" }).success).toBe(false);
    expect(OrgThemeInputSchema.safeParse({ customCss: '@import url("https://evil.test/x.css");' }).success).toBe(false);
    expect(OrgThemeInputSchema.safeParse({ customCss: "body { background: url(https://evil.test/a.png); }" }).success).toBe(false);
  });

  it("parses JSONC (comments, trailing commas, strings with // and /*) and validates flamingo.jsonc manifests", () => {
    const raw = `
      // Top-level comment
      {
        "schemaVersion": 1,
        "name": "agent-board", /* inline block comment */
        "description": "URLs like https://example.com//a/*b*/ stay intact",
        "rules": "flamingo.rules",
        "extensions": ["comments"],
        "pages": {
          "dir": "pages",
          "spa": true,
          "theme": "inherit",
          "routes": {
            "/embed.html": { "hideChrome": true, "theme": "none", },
          },
        },
        "apis": {
          "github": {
            "name": "GitHub",
            "hosts": ["api.github.com"],
            "auth": {
              "type": "oauth2",
              "preset": "github",
              "clientId": "Iv1.123",
              "clientSecret": { "$secretEnv": "GITHUB_CLIENT_SECRET" },
            },
          },
        },
      }
    `;
    const parsed = parseJsonc(raw, "flamingo.jsonc");
    const manifest = DatabaseProjectManifestSchema.parse(parsed);
    expect(manifest.name).toBe("agent-board");
    expect(manifest.description).toBe("URLs like https://example.com//a/*b*/ stay intact");
    expect(manifest.extensions).toEqual(["comments"]);
    expect(manifest.pages?.routes?.["/embed.html"]?.theme).toBe("none");
    expect(typeof manifest.apis).toBe("object");

    expect(() => parseJsonc("{ /* unterminated", "bad.jsonc")).toThrow(/bad\.jsonc.*Unterminated/);
  });

  it("reduces sandbox URLs in log text to the route they name, also through the pattern's source", () => {
    const stack = "TypeError: boom\n    at render (https://flamingo.test/sandbox/tok_1/app.js:42:10)\n    at main (/sandbox-ext/tok_2/:10:2)";
    const stripped = "TypeError: boom\n    at render (/app.js:42:10)\n    at main (/:10:2)";
    expect(stripSandboxUrls(stack)).toBe(stripped);
    expect(stripSandboxUrls("no sandbox here: /sandboxes/x")).toBe("no sandbox here: /sandboxes/x");
    // A page's injected script rebuilds the pattern from its source (see `injectSandboxBootstrap`).
    const rebuilt = new RegExp(JSON.parse(JSON.stringify(SANDBOX_URL_IN_TEXT.source)) as string, "g");
    expect(stack.replace(rebuilt, (_match, slash: string) => slash || "/")).toBe(stripped);
  });
});
