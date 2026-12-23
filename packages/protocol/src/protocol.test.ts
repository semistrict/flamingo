import { describe, expect, it } from "vitest";
import {
  ConnectionChangeSchema,
  ConnectionRegistrationSchema,
  findProviderById,
  isSafeApiPath,
  matchApiPath,
  matchProviderByHosts,
  OAUTH_PRESETS,
  SiteApiSchema,
  ProjectApiSpecSchema,
  PROVIDER_CATALOG,
  resolveOAuthConfig,
  createId,
  doNames,
  isValidSiteId,
  SiteNameSchema,
  defaultCloneName,
  SiteProjectManifestSchema,
  FlamingoError,
  formatApiKey,
  googleFontsUrlForTheme,
  InboxNotifySchema,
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
  sanitizeInboxHref,
  stripSandboxUrls,
} from "./index.ts";

describe("@flamingo/protocol", () => {
  it("generates prefixed time-sortable IDs and validates site IDs", () => {
    const a = createId("org", 1_700_000_000_000);
    const b = createId("org", 1_700_000_001_000);
    expect(a.startsWith("org_")).toBe(true);
    expect(b.startsWith("org_")).toBe(true);
    expect(a < b).toBe(true);
    const s = createId("site", 1_700_000_000_000);
    expect(s.startsWith("site_")).toBe(true);
    expect(isValidSiteId(s)).toBe(true);
    expect(isValidSiteId("site_my-site_1")).toBe(true);
    expect(isValidSiteId("db_123")).toBe(false);
    expect(doNames.site(a, s)).toBe(`site:${a}:${s}`);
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

  it("names clones after their source, within the site name limit", () => {
    expect(defaultCloneName("billing")).toBe("billing (copy)");
    const long = defaultCloneName("x".repeat(64));
    expect([long.length, long.endsWith(" (copy)"), SiteNameSchema.safeParse(long).success]).toEqual([64, true, true]);
  });

  it("formats and parses prefix-routed API keys", () => {
    const orgId = createId("org");
    const keyId = createId("key");
    const secret = "0123456789abcdef0123456789abcdef";
    const key = formatApiKey(orgId, keyId, secret);
    expect(parseApiKey(key)).toEqual({ orgId, keyId, secret, raw: key });
    const derivedOrgId = "org_0123456789abcdef0123";
    const derivedKey = formatApiKey(derivedOrgId, keyId, secret);
    expect(parseApiKey(derivedKey)).toEqual({ orgId: derivedOrgId, keyId, secret, raw: derivedKey });
    expect(parseApiKey(formatApiKey("tnt_0123456789abcdef0123", keyId, secret))).toBeNull();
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
    expect(() => parseDocumentPath("flamingo:apis/api_1")).toThrow(
      "The 'flamingo:' namespace is reserved for built-in top-level collections (flamingo:comments).",
    );
    expect(() => parseCollectionPath("flamingo:secrets")).toThrow(
      "The 'flamingo:' namespace is reserved for built-in top-level collections (flamingo:comments).",
    );
    expect(() => parseCollectionPath("flamingo:pages")).toThrow(
      "The 'flamingo:' namespace is reserved for built-in top-level collections (flamingo:comments).",
    );
    expect(() => parseCollectionPath("flamingo:bindings")).toThrow(
      "The 'flamingo:' namespace is reserved for built-in top-level collections (flamingo:comments).",
    );
    expect(() => parseCollectionPath("users/u1/flamingo:comments")).toThrow(
      "The 'flamingo:' namespace is reserved for built-in top-level collections (flamingo:comments).",
    );
    expect(parseCollectionPath("flamingo:comments").collectionPath).toBe("flamingo:comments");
    expect(parseDocumentPath("flamingo:comments/thr_1/replies/rep_1").collectionPath).toBe(
      "flamingo:comments/thr_1/replies",
    );
    expect(parseDocumentPath("flamingo:comments/thr_1/reactions/usr_1").collectionPath).toBe(
      "flamingo:comments/thr_1/reactions",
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
        "site": {
          "dir": "site",
          "spa": true,
          "theme": "inherit",
          "redirects": { "/old": "/new" },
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
    const manifest = SiteProjectManifestSchema.parse(parsed);
    expect(manifest.name).toBe("agent-board");
    expect(manifest.description).toBe("URLs like https://example.com//a/*b*/ stay intact");
    expect(manifest.site?.routes?.["/embed.html"]?.theme).toBe("none");
    expect(typeof manifest.apis).toBe("object");

    expect(() => parseJsonc("{ /* unterminated", "bad.jsonc")).toThrow(/bad\.jsonc.*Unterminated/);
  });

  it("validates optional starter metadata and explicit aws_oidc connection APIs in flamingo.jsonc manifests", () => {
    const manifest = SiteProjectManifestSchema.parse(
      parseJsonc(`{
        "schemaVersion": 1,
        "name": "aws-ops",
        "starter": {
          "slug": "aws-ops",
          "title": "Keyless AWS Ops Dashboard",
          "summary": "CloudWatch, Cost Explorer, Lambda, S3, and EC2 over keyless OIDC.",
          "category": "ops",
          "order": 35,
          "highlights": ["Keyless AWS OIDC", "Live snapshots"],
          "requiresConnections": ["aws"],
        },
        "apis": {
          "aws": {
            "hosts": [
              "monitoring.us-east-1.amazonaws.com",
              "ce.us-east-1.amazonaws.com",
              "s3.us-east-1.amazonaws.com",
              "lambda.us-east-1.amazonaws.com",
              "ec2.us-east-1.amazonaws.com",
            ],
            "auth": { "type": "connection", "name": "aws" },
          },
        },
      }`),
    );
    expect(manifest.starter).toEqual({
      slug: "aws-ops",
      title: "Keyless AWS Ops Dashboard",
      summary: "CloudWatch, Cost Explorer, Lambda, S3, and EC2 over keyless OIDC.",
      category: "ops",
      order: 35,
      highlights: ["Keyless AWS OIDC", "Live snapshots"],
      requiresConnections: ["aws"],
    });
    expect(typeof manifest.apis === "object" && manifest.apis !== null && "aws" in manifest.apis).toBe(true);

    // Backwards compatibility: manifests without `starter` remain valid.
    expect(SiteProjectManifestSchema.parse({ schemaVersion: 1, name: "legacy" }).starter).toBeUndefined();

    // Reject invalid starter slugs and categories.
    expect(
      SiteProjectManifestSchema.safeParse({
        schemaVersion: 1,
        starter: { slug: "Bad_Slug", title: "X", summary: "Y", category: "ops" },
      }).success,
    ).toBe(false);
    expect(
      SiteProjectManifestSchema.safeParse({
        schemaVersion: 1,
        starter: { slug: "ok-slug", title: "X", summary: "Y", category: "unknown" },
      }).success,
    ).toBe(false);
  });

  it("reduces sandbox URLs in log text to the route they name, also through the pattern's source", () => {
    const stack = "TypeError: boom\n    at render (https://flamingo.test/sandbox/tok_1/app.js:42:10)\n    at main (/sandbox/tok_2/:10:2)";
    const stripped = "TypeError: boom\n    at render (/app.js:42:10)\n    at main (/:10:2)";
    expect(stripSandboxUrls(stack)).toBe(stripped);
    expect(stripSandboxUrls("no sandbox here: /sandboxes/x")).toBe("no sandbox here: /sandboxes/x");
    // A page's injected script rebuilds the pattern from its source (see `injectSandboxBootstrap`).
    const rebuilt = new RegExp(JSON.parse(JSON.stringify(SANDBOX_URL_IN_TEXT.source)) as string, "g");
    expect(stack.replace(rebuilt, (_match, slash: string) => slash || "/")).toBe(stripped);
  });
});

describe("connection providers", () => {
  const curated = [
    ["github", "api.github.com", "/user"],
    ["google-workspace", "www.googleapis.com", "/oauth2/v3/userinfo"],
    ["notion", "api.notion.com", "/v1/users/me"],
    ["slack", "slack.com", "/api/auth.test"],
    ["linear", "api.linear.app", "/graphql"],
    ["stripe", "api.stripe.com", "/v1/account"],
    ["discord", "discord.com", "/api/v10/users/@me"],
    ["jira", "api.atlassian.com", "/me"],
    ["figma", "api.figma.com", "/v1/me"],
    ["openai", "api.openai.com", "/v1/models"],
    ["anthropic", "api.anthropic.com", "/v1/models"],
    ["cloudflare", "api.cloudflare.com", "/client/v4/user"],
  ] as const;

  it.each(curated)("validates %s preset metadata, probes, and registrations", (id, host, path) => {
    const provider = findProviderById(id)!;
    expect(matchProviderByHosts([host])).toBe(provider);
    expect(provider.probe?.url).toBe("https://" + host + path);
    if (provider.serviceProbe) {
      const probeUrl = new URL(provider.serviceProbe.url);
      expect(probeUrl.protocol).toBe("https:");
      expect(provider.hosts).toContain(probeUrl.hostname);
    }
    const explicitApi = {
      hosts: [host],
      auth: { type: "connection" as const, name: id },
    };
    expect(SiteApiSchema.parse(explicitApi)).toMatchObject({ hosts: [host], auth: { type: "connection", name: id, scopes: [], tools: [] } });
    expect(ProjectApiSpecSchema.parse(explicitApi)).toMatchObject({ hosts: [host], auth: { type: "connection", name: id, scopes: [], tools: [] } });
    if (provider.oauth) {
      expect(provider.setup.oauth).toMatch(/^https:\/\//);
      const app = { kind: "oauth2", preset: id, hosts: provider.hosts, clientId: "app" };
      expect(ConnectionRegistrationSchema.parse(app)).toMatchObject({ ...app, host });
      expect(ConnectionRegistrationSchema.safeParse({ ...app, hosts: [host, "other.example.org"] }).success).toBe(false);
    }
    if (provider.service) {
      expect(provider.setup.service).toMatch(/^https:\/\//);
      const { field, valuePrefix } = provider.service;
      const key = { kind: "header", preset: id, host, field, valuePrefix, defaultHeaders: provider.defaultHeaders };
      expect(ConnectionRegistrationSchema.parse(key)).toEqual(key);
    }
  });

  it("requires a complete host match and keeps custom destinations explicit", () => {
    expect(PROVIDER_CATALOG).toHaveLength(curated.length + 2); // + aws (keyless OIDC) + custom
    expect(findProviderById("custom")?.name).toBe("Custom API");
    expect(findProviderById("aws")?.name).toBe("AWS");
    expect(findProviderById("constructor")).toBeUndefined();
    expect(matchProviderByHosts([])).toBeUndefined();
    expect(matchProviderByHosts(["api.github.com.example.org"])).toBeUndefined();
    expect(matchProviderByHosts(["api.github.com", "api.stripe.com"])).toBeUndefined();
    expect(matchProviderByHosts(["gmail.googleapis.com", "DOCS.GOOGLEAPIS.COM"])?.id).toBe("google-workspace");
    expect(matchProviderByHosts(["s3.eu-west-1.amazonaws.com", "logs.eu-west-1.amazonaws.com"])?.id).toBe("aws");
    expect(matchProviderByHosts(["my-bucket.s3.us-west-2.amazonaws.com"])?.id).toBe("aws");
    expect(matchProviderByHosts(["s3.us-east-1.amazonaws.com.example.org"])).toBeUndefined();
  });

  it("retains the legacy Google host and preset while limiting new registrations to the catalog", () => {
    const app = { kind: "oauth2", host: "storage.googleapis.com", preset: "google", clientId: "app" };
    expect(ConnectionRegistrationSchema.parse(app)).toEqual(app);
    expect(ConnectionRegistrationSchema.safeParse({ ...app, preset: "google-workspace" }).success).toBe(false);
    expect(findProviderById("google")).toBe(findProviderById("google-workspace"));
    expect(OAUTH_PRESETS.google).toBe(OAUTH_PRESETS["google-workspace"]);
    expect(OAUTH_PRESETS.google).toMatchObject({
      pkce: true, extraIdentityScopes: ["openid", "email"],
      authorizeParams: { access_type: "offline", prompt: "consent", include_granted_scopes: "true" },
    });
  });

  it("keeps provider-specific identity, exchange and refresh settings when resolving OAuth", () => {
    expect(resolveOAuthConfig({ preset: "github" }).scopeImplications).toEqual({ repo: ["public_repo"], user: ["read:user", "user:email"] });
    expect(resolveOAuthConfig({ preset: "notion" })).toMatchObject({
      pkce: false, tokenAuthMethod: "basic", tokenBodyFormat: "json", authorizeParams: { owner: "user" },
      scopesHandledByProvider: true, identity: { source: "token_response", subjectPath: "owner.user.id", labelPath: "workspace_name" },
    });
    expect(resolveOAuthConfig({ preset: "slack" })).toMatchObject({
      pkce: false, scopeParam: "user_scope", scopeSeparator: ",", tokenResponsePath: "authed_user",
    });
    expect(resolveOAuthConfig({ preset: "linear" })).toMatchObject({ pkce: true, authorizeParams: { actor: "user" } });
    expect(findProviderById("linear")?.probe).toMatchObject({ method: "POST", body: { query: "{ viewer { id email name } }" } });
    expect(resolveOAuthConfig({ preset: "stripe" })).toMatchObject({ pkce: false, identity: { source: "token_response", subjectPath: "stripe_user_id" } });
    expect(resolveOAuthConfig({ preset: "discord" }).pkce).toBe(true);
    expect(resolveOAuthConfig({ preset: "jira" })).toMatchObject({
      tokenBodyFormat: "json", pkce: false, authorizeParams: { audience: "api.atlassian.com", prompt: "consent" },
    });
    expect(resolveOAuthConfig({ preset: "figma" })).toMatchObject({
      tokenAuthMethod: "basic", pkce: true, refreshUrl: "https://api.figma.com/v1/oauth/refresh",
    });
    expect(resolveOAuthConfig({ preset: "slack", tokenResponsePath: null }).tokenResponsePath).toBeNull();
  });

  it("distinguishes raw credentials, authorization schemes and provider headers", () => {
    expect(findProviderById("linear")?.service?.valuePrefix).toBeUndefined();
    expect(findProviderById("discord")?.service?.valuePrefix).toBe("Bot ");
    expect(findProviderById("figma")?.service?.field).toBe("X-Figma-Token");
    expect(findProviderById("github")).toMatchObject({
      service: { field: "Authorization", valuePrefix: "Bearer " },
      defaultHeaders: { "User-Agent": "Flamingo", Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      allowedResponseHeaders: ["link", "x-ratelimit-remaining", "x-ratelimit-reset"],
    });
    expect(findProviderById("notion")?.defaultHeaders).toEqual({ "Notion-Version": "2022-06-28" });
    expect(findProviderById("stripe")?.allowedRequestHeaders).toEqual(["idempotency-key", "stripe-version"]);
    expect(findProviderById("openai")?.allowedRequestHeaders).toEqual(["openai-organization", "openai-project"]);
    expect(findProviderById("anthropic")).toMatchObject({
      service: { field: "x-api-key" }, defaultHeaders: { "anthropic-version": "2023-06-01" }, allowedRequestHeaders: ["anthropic-beta"],
    });
  });

  it("normalizes primary hosts and rejects unsafe header defaults and mismatched endpoints", () => {
    const key = { kind: "header", field: "X-Key", host: "one.example.org" };
    expect(ConnectionRegistrationSchema.parse({ ...key, hosts: ["two.example.org", key.host] }).hosts)
      .toEqual([key.host, "two.example.org"]);
    for (const extra of [
      { host: undefined }, { defaultHeaders: { Host: "other" } }, { defaultHeaders: { "X-KEY": "other" } },
      { defaultHeaders: { "X-Note": "a\nb" } }, { valuePrefix: "a\rb" }, { preset: "github" },
    ]) expect(ConnectionRegistrationSchema.safeParse({ ...key, ...extra }).success).toBe(false);
    const app = { kind: "oauth2", host: key.host, clientId: "app", preset: "custom",
      authorizeUrl: "https://one.example.org/start", tokenUrl: "https://one.example.org/token" };
    expect(ConnectionRegistrationSchema.parse(app)).toEqual(app);
    expect(ConnectionRegistrationSchema.safeParse({ ...app, hosts: ["two.example.org"] }).success).toBe(false);
  });

  it("requires a revision for deletion and keeps probe input free of credentials", () => {
    const change = { name: "work", action: "delete" };
    expect(ConnectionChangeSchema.safeParse(change).success).toBe(false);
    expect(ConnectionChangeSchema.parse({ ...change, revision: "r" }).action).toBe("delete");
    expect(ConnectionChangeSchema.parse({ name: "work", action: "test" }).action).toBe("test");
    expect(ConnectionChangeSchema.safeParse({ name: "work", action: "test", secret: "value" }).success).toBe(false);
    expect(ConnectionChangeSchema.parse({ action: "discover", issuer: "https://auth.example.org" })).toEqual({
      action: "discover", issuer: "https://auth.example.org",
    });
    expect(ConnectionChangeSchema.safeParse({ action: "discover" }).success).toBe(false);
    expect(ConnectionChangeSchema.safeParse({ action: "discover", issuer: "http://auth.example.org" }).success).toBe(false);
    expect(ConnectionChangeSchema.safeParse({ action: "discover", issuer: "https://auth.example.org", name: "x" }).success).toBe(false);
  });

  it("configures Cloudflare dual-mode auth and serviceProbe", () => {
    const cf = findProviderById("cloudflare")!;
    expect(cf.category).toBe("developer");
    expect(cf.hosts).toEqual(["api.cloudflare.com"]);
    expect(cf.service).toMatchObject({ field: "Authorization", valuePrefix: "Bearer " });
    expect(cf.probe).toEqual({ url: "https://api.cloudflare.com/client/v4/user", method: "GET" });
    expect(cf.serviceProbe).toEqual({ url: "https://api.cloudflare.com/client/v4/accounts?per_page=1", method: "GET" });
    expect(resolveOAuthConfig({ preset: "cloudflare" })).toMatchObject({
      authorizeUrl: "https://dash.cloudflare.com/oauth2/auth",
      tokenUrl: "https://dash.cloudflare.com/oauth2/token",
      pkce: true,
      extraIdentityScopes: ["user:read", "offline_access"],
      identity: { source: "probe", subjectPath: "result.id", labelPath: "result.email" },
    });
  });

  it("validates open-standards bearer, basic, multi-header, client_credentials OAuth, and host-pinned probePath", () => {
    expect(ConnectionRegistrationSchema.parse({
      kind: "bearer", host: "api.example.org", probePath: "/v1/me?fields=id",
    })).toMatchObject({ kind: "bearer", host: "api.example.org", probePath: "/v1/me?fields=id" });

    expect(ConnectionRegistrationSchema.parse({
      kind: "basic", hosts: ["api.example.org", "uploads.example.org"], probePath: "/health",
    })).toMatchObject({ kind: "basic", host: "api.example.org", hosts: ["api.example.org", "uploads.example.org"] });

    expect(ConnectionRegistrationSchema.parse({
      kind: "headers", host: "api.example.org", fields: ["X-API-Key", "X-Account-ID"],
    })).toMatchObject({ kind: "headers", fields: ["X-API-Key", "X-Account-ID"] });

    // Reject reserved, duplicate, or conflicting multi-header fields
    for (const badHeaders of [
      { fields: [] },
      { fields: ["Host"] },
      { fields: ["Cookie"] },
      { fields: ["CF-Connecting-IP"] },
      { fields: ["X-Flamingo-Site"] },
      { fields: ["X-HTTP-Method-Override"] },
      { fields: ["X-API-Key", "x-api-key"] },
      { fields: ["X-API-Key"], defaultHeaders: { "x-api-key": "override" } },
    ]) {
      expect(ConnectionRegistrationSchema.safeParse({ kind: "headers", host: "api.example.org", ...badHeaders }).success).toBe(false);
    }

    // Reject unsafe probePath values (zero SSRF)
    for (const probePath of [
      "https://evil.example.org/me",
      "//evil.example.org/me",
      "/../secret",
      "/v1/%2e%2e/admin",
      "/v1/me#frag",
      "/v1/me bad",
      "v1/me",
    ]) {
      expect(ConnectionRegistrationSchema.safeParse({ kind: "bearer", host: "api.example.org", probePath }).success).toBe(false);
    }

    // Open-standards client_credentials OAuth 2.0 (no authorizeUrl required, supports issuer + wire options)
    const m2m = ConnectionRegistrationSchema.parse({
      kind: "oauth2",
      host: "api.example.org",
      clientId: "svc_123",
      grantType: "client_credentials",
      issuer: "https://auth.example.org",
      tokenUrl: "https://auth.example.org/oauth/token",
      tokenAuthMethod: "client_secret_basic",
      tokenBodyFormat: "json",
      scopeSeparator: " ",
      defaultScopes: ["metrics:read"],
      probePath: "/v1/ping",
    });
    expect(m2m.kind).toBe("oauth2");
    if (m2m.kind === "oauth2") {
      expect(resolveOAuthConfig(m2m)).toMatchObject({
        authorizeUrl: "",
        tokenUrl: "https://auth.example.org/oauth/token",
        tokenAuthMethod: "client_secret_basic",
        tokenBodyFormat: "json",
        grantType: "client_credentials",
        issuer: "https://auth.example.org",
      });
    }

    // Reject SSRF/private issuers and mismatched OAuth origins
    for (const badOAuth of [
      { kind: "oauth2", host: "api.example.org", clientId: "c", grantType: "client_credentials" }, // missing tokenUrl
      { kind: "oauth2", host: "api.example.org", clientId: "c", grantType: "client_credentials", tokenUrl: "https://api.example.org/token", userInfoUrl: "https://api.example.org/me" },
      { kind: "oauth2", host: "api.example.org", clientId: "c", grantType: "client_credentials", issuer: "https://127.0.0.1", tokenUrl: "https://127.0.0.1/token" },
      { kind: "oauth2", host: "api.example.org", clientId: "c", grantType: "client_credentials", issuer: "https://169.254.169.254", tokenUrl: "https://169.254.169.254/token" },
      { kind: "oauth2", host: "api.example.org", clientId: "c", grantType: "client_credentials", issuer: "https://auth.internal", tokenUrl: "https://auth.internal/token" },
      { kind: "oauth2", host: "api.example.org", clientId: "c", grantType: "client_credentials", issuer: "https://auth.example.org", tokenUrl: "https://evil.example.org/token" },
      { kind: "oauth2", host: "api.example.org", clientId: "c", authorizeUrl: "https://api.example.org/auth", tokenUrl: "https://api.example.org/token", refreshUrl: "https://other.example.org/refresh" },
    ]) {
      expect(ConnectionRegistrationSchema.safeParse(badOAuth).success).toBe(false);
    }
  });

  it("validates keyless aws_oidc connections and enforces partition-safe AWS hosts", () => {
    const aws = findProviderById("aws")!;
    expect(aws.category).toBe("developer");
    expect(aws.awsOidc).toEqual({ defaultRegion: "us-east-1", defaultAudience: "sts.amazonaws.com" });
    expect(aws.setup.awsOidc).toMatch(/^https:\/\//);

    // Derive default STS host automatically with default audience & durationSeconds (no services field required)
    const parsed = ConnectionRegistrationSchema.parse({
      kind: "aws_oidc",
      roleArn: "arn:aws:iam::123456789012:role/ops/flamingo-reader",
      region: "us-west-2",
    });
    expect(parsed).toEqual({
      kind: "aws_oidc",
      roleArn: "arn:aws:iam::123456789012:role/ops/flamingo-reader",
      region: "us-west-2",
      durationSeconds: 900,
      audience: "sts.amazonaws.com",
      host: "sts.us-west-2.amazonaws.com",
      hosts: ["sts.us-west-2.amazonaws.com"],
    });
    expect("services" in parsed).toBe(false);

    // Unknown `services` field is rejected by strict schema
    expect(
      ConnectionRegistrationSchema.safeParse({
        kind: "aws_oidc",
        roleArn: "arn:aws:iam::123456789012:role/ops/legacy-reader",
        region: "us-west-2",
        services: ["s3", "ce", "logs"],
        hosts: ["s3.us-west-2.amazonaws.com", "ce.us-east-1.amazonaws.com", "logs.us-west-2.amazonaws.com"],
      }).success,
    ).toBe(false);

    // Any valid AWS service host in the same partition (including virtual-hosted S3, global IAM, and non-catalog services) is allowed
    expect(ConnectionRegistrationSchema.parse({
      kind: "aws_oidc",
      preset: "aws",
      roleArn: "arn:aws:iam::123456789012:role/s3-reader",
      region: "us-east-1",
      hosts: [
        "my-app-bucket.s3.us-east-1.amazonaws.com",
        "secretsmanager.eu-west-1.amazonaws.com",
        "iam.amazonaws.com",
      ],
      durationSeconds: 1800,
    })).toMatchObject({
      host: "my-app-bucket.s3.us-east-1.amazonaws.com",
      durationSeconds: 1800,
    });

    // Reject invalid ARNs, partitions, regions, durations, non-AWS/cross-partition hosts, and SigV4 header overrides
    for (const badAws of [
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:user/bob", region: "us-east-1" },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::12345:role/short-acct", region: "us-east-1" },
      { kind: "aws_oidc", roleArn: "arn:aws-us-gov:iam::123456789012:role/gov", region: "us-east-1" },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:role/prod", region: "not_a_region" },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1", durationSeconds: 600 },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1", durationSeconds: 7200 },
      { kind: "aws_oidc", roleArn: "arn:aws-us-gov:iam::123456789012:role/gov", region: "us-gov-west-1", host: "ce.us-east-1.amazonaws.com" },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1", host: "s3.us-gov-west-1.amazonaws.com" },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1", host: "ec2-1-2-3-4.compute-1.amazonaws.com" },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1", host: "evil.example.org" },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1", defaultHeaders: { "X-Amz-Date": "20260101T000000Z" } },
      { kind: "header", preset: "aws", host: "s3.us-east-1.amazonaws.com", field: "Authorization" },
    ]) {
      expect(ConnectionRegistrationSchema.safeParse(badAws).success).toBe(false);
    }

    // Keyless aws_oidc create does not accept a static secret
    const validAwsReg = {
      kind: "aws_oidc",
      roleArn: "arn:aws:iam::123456789012:role/prod",
      region: "us-east-1",
    };
    expect(ConnectionChangeSchema.safeParse({ action: "create", name: "aws-prod", registration: validAwsReg }).success).toBe(true);
    expect(ConnectionChangeSchema.safeParse({ action: "create", name: "aws-prod", registration: validAwsReg, secret: "AKIA_STATIC" }).success).toBe(false);
  });

  it("matches API paths with segment-aware wildcards and rejects traversal/encoded escapes", () => {
    // Default "/" matches any safe path
    expect(matchApiPath("/", "/")).toBe(true);
    expect(matchApiPath("/", "/anything/here")).toBe(true);
    expect(matchApiPath("/", "/repos/acme/app/compare/main...feature")).toBe(true);
    for (const unsafe of [
      "",
      "relative/path",
      "/%2e%2e/admin",
      "/%2E/admin",
      "/a/%2f/b",
      "/a/%5c/b",
      "/a/%252e/b",
      "/a\\b",
      "/a//b",
      "//evil.example/a",
      "/../admin",
      "/a/..",
      "/a/./b",
      "/a/.",
      "/a?query=1",
      "/a#hash",
      "/a\x00b",
    ]) {
      expect(isSafeApiPath(unsafe), unsafe).toBe(false);
      expect(matchApiPath("/", unsafe), unsafe).toBe(false);
    }

    // Exact literal without trailing slash or wildcard
    expect(matchApiPath("/mcp/v1", "/mcp/v1")).toBe(true);
    expect(matchApiPath("/mcp/v1", "/mcp/v1foo")).toBe(false);
    expect(matchApiPath("/mcp/v1", "/mcp/v10/x")).toBe(false);
    expect(matchApiPath("/mcp/v1", "/mcp/v1/extra")).toBe(false);
    expect(matchApiPath("/mcp/v1", "/mcp/v1/%2e%2e/admin")).toBe(false);

    // Trailing slash literal enforces segment boundary
    expect(matchApiPath("/v1/", "/v1/")).toBe(true);
    expect(matchApiPath("/v1/", "/v1/items")).toBe(true);
    expect(matchApiPath("/v1/", "/v1/items/123")).toBe(true);
    expect(matchApiPath("/v1/", "/v1")).toBe(false);
    expect(matchApiPath("/v1/", "/v10/items")).toBe(false);
    expect(matchApiPath("/v1/", "/v1/%2e%2e/admin")).toBe(false);

    // Terminal /* matches parent and deeper segments, never sibling prefixes
    expect(matchApiPath("/v1/customers/*", "/v1/customers")).toBe(true);
    expect(matchApiPath("/v1/customers/*", "/v1/customers/")).toBe(true);
    expect(matchApiPath("/v1/customers/*", "/v1/customers/123")).toBe(true);
    expect(matchApiPath("/v1/customers/*", "/v1/customers/123/charges")).toBe(true);
    expect(matchApiPath("/v1/customers/*", "/v1/customers-secret")).toBe(false);
    expect(matchApiPath("/v1/customers/*", "/v1/customers2")).toBe(false);
    expect(matchApiPath("/v1/customers/*", "/v1/customers/%2e%2e/admin")).toBe(false);

    // Interior * segments match single non-empty segments
    expect(matchApiPath("/repos/*/*/pulls/*", "/repos/acme/app/pulls")).toBe(true);
    expect(matchApiPath("/repos/*/*/pulls/*", "/repos/acme/app/pulls/42")).toBe(true);
    expect(matchApiPath("/repos/*/*/pulls/*", "/repos/acme/app/pulls/42/files")).toBe(true);
    expect(matchApiPath("/repos/*/*/pulls/*", "/repos/acme/pulls/42")).toBe(false);
    expect(matchApiPath("/repos/*/*/pulls/*", "/repos/acme/app/issues/42")).toBe(false);
    expect(matchApiPath("/orgs/*/repos", "/orgs/acme/repos")).toBe(true);
    expect(matchApiPath("/orgs/*/repos", "/orgs/acme/repos/extra")).toBe(false);
    expect(matchApiPath("/orgs/*/repos/", "/orgs/acme/repos/42")).toBe(true);
    expect(matchApiPath("/orgs/*/repos/", "/orgs/acme/repos")).toBe(false);

    // Reject partial-segment wildcards, double stars, and unsafe patterns
    expect(matchApiPath("/v1/customers*", "/v1/customers")).toBe(false);
    expect(matchApiPath("/v1/customers/**", "/v1/customers/123")).toBe(false);
    expect(matchApiPath("/v1/../admin", "/admin")).toBe(false);
  });

  it("rejects protocol-relative and backslash open-redirect inbox hrefs", () => {
    expect(sanitizeInboxHref("/sites/org_1/site_1/pricing#fl-comment=rec_1")).toBe(
      "/sites/org_1/site_1/pricing#fl-comment=rec_1",
    );
    expect(sanitizeInboxHref("/console/sites/site_1/records")).toBe(
      "/console/sites/site_1/records",
    );

    for (const bad of [
      "//evil.example",
      "//evil.example/path",
      "/\\evil.example",
      "/\\evil.example/path",
      "/foo\\bar",
      "https://evil.example/path",
      "javascript:alert(1)",
      "/\t/evil.example",
    ]) {
      expect(sanitizeInboxHref(bad), bad).toBeNull();
      expect(InboxNotifySchema.safeParse({ title: "Hi", href: bad }).success, bad).toBe(false);
    }

    expect(
      InboxNotifySchema.safeParse({ title: "Hi", href: "/sites/org_1/site_1/pricing#fl-comment=rec_1" }).success,
    ).toBe(true);
  });
});
