import { describe, expect, it } from "vitest";
import {
  checkAllowedApiOperation,
  ConnectionChangeSchema,
  ConnectionRegistrationSchema,
  expandPresetBundles,
  findProviderById,
  matchApiPath,
  matchProviderByHosts,
  OAUTH_PRESETS,
  PageApiSchema,
  ProjectApiSpecSchema,
  PROVIDER_CATALOG,
  resolveOAuthConfig,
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

  it("validates optional starter metadata and aws_oidc bundled APIs in flamingo.jsonc manifests", () => {
    const manifest = DatabaseProjectManifestSchema.parse(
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
            "preset": "aws",
            "bundles": ["cloudwatch-metrics-read", "cost-explorer-read", "s3-read", "lambda-read", "ec2-read"],
            "auth": { "type": "connection", "name": "aws", "kind": "aws_oidc" },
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
    expect(DatabaseProjectManifestSchema.parse({ schemaVersion: 1, name: "legacy" }).starter).toBeUndefined();

    // Reject invalid starter slugs and categories.
    expect(
      DatabaseProjectManifestSchema.safeParse({
        schemaVersion: 1,
        starter: { slug: "Bad_Slug", title: "X", summary: "Y", category: "ops" },
      }).success,
    ).toBe(false);
    expect(
      DatabaseProjectManifestSchema.safeParse({
        schemaVersion: 1,
        starter: { slug: "ok-slug", title: "X", summary: "Y", category: "unknown" },
      }).success,
    ).toBe(false);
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

describe("connection providers", () => {
  const curated = [
    ["github", "api.github.com", "/user", "profile repos-read issues-prs graphql"],
    ["google-workspace", "www.googleapis.com", "/oauth2/v3/userinfo",
      "calendar-read calendar-write calendar-mcp gmail-read gmail-send drive-read drive-file docs-read docs-write sheets-read sheets-write"],
    ["notion", "api.notion.com", "/v1/users/me", "pages-read pages-write databases"],
    ["slack", "slack.com", "/api/auth.test", "channels-read messages-write users-read search"],
    ["linear", "api.linear.app", "/graphql", "read write issues-create"],
    ["stripe", "api.stripe.com", "/v1/account", "customers-read billing-read checkout-write"],
    ["discord", "discord.com", "/api/v10/users/@me", "identity guilds channels-bot"],
    ["jira", "api.atlassian.com", "/me", "jira-read jira-write"],
    ["figma", "api.figma.com", "/v1/me", "files-read comments-write"],
    ["openai", "api.openai.com", "/v1/models", "responses-chat embeddings models-read"],
    ["anthropic", "api.anthropic.com", "/v1/models", "messages models-read"],
    ["cloudflare", "api.cloudflare.com", "/client/v4/user",
      "accounts-zones-read dns-read dns-write workers-read workers-observability d1-read d1-query r2-read kv-read pages-read analytics-graphql"],
  ] as const;

  it.each(curated)("expands every %s bundle to a valid connection", (id, host, path, bundles) => {
    const provider = findProviderById(id)!;
    expect(matchProviderByHosts([host])).toBe(provider);
    expect(provider.probe?.url).toBe("https://" + host + path);
    if (provider.serviceProbe) {
      const probeUrl = new URL(provider.serviceProbe.url);
      expect(probeUrl.protocol).toBe("https:");
      expect(provider.hosts).toContain(probeUrl.hostname);
    }
    expect(provider.bundles.map(b => b.id)).toEqual(bundles.split(" "));
    for (const bundle of provider.bundles) {
      const expanded = expandPresetBundles(id, [bundle.id]);
      expect(PageApiSchema.parse(expanded)).toEqual(expanded);
      expect(matchProviderByHosts(expanded.hosts)).toBe(provider);
      expect(ProjectApiSpecSchema.parse({ preset: id, bundles: [bundle.id] })).toEqual(expanded);
    }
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
      expect(expandPresetBundles(id, [provider.bundles[0]!.id], { kind: "header" }).auth.scopes).toEqual([]);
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
    expect(expandPresetBundles("google", ["calendar-mcp"], { connectionName: "agenda" })).toEqual({
      hosts: ["calendarmcp.googleapis.com"], paths: ["/mcp/v1"], methods: ["POST"],
      auth: { type: "connection", name: "agenda", scopes: ["https://www.googleapis.com/auth/calendar.events.readonly"], tools: ["list_events"] },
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

  it("deduplicates permissions and rejects unknown bundles or ambiguous overrides", () => {
    const request = expandPresetBundles("linear", ["read", "write", "read"]);
    expect(request.paths).toEqual(["/graphql"]);
    expect(request.methods).toEqual(["POST"]);
    expect(request.auth.scopes).toEqual(["read", "write"]);
    expect(expandPresetBundles("google", ["docs-read", "gmail-read"]).hosts).toEqual(["docs.googleapis.com", "gmail.googleapis.com"]);
    expect(() => expandPresetBundles("unknown", ["read"])).toThrow(FlamingoError);
    expect(() => expandPresetBundles("google", ["calendar-mcp", "gmail-send"])).toThrow(FlamingoError);
    for (const bundles of [[], ["unknown"]]) {
      expect(ProjectApiSpecSchema.safeParse({ preset: "github", bundles }).success).toBe(false);
    }
    const spec = { preset: "github", bundles: ["profile"], auth: { type: "connection", name: "work", kind: "header" } };
    expect(ProjectApiSpecSchema.parse(spec).auth).toEqual({ type: "connection", name: "work", scopes: [], tools: [] });
    expect(ProjectApiSpecSchema.safeParse({ ...spec, hosts: ["other.example.org"] }).success).toBe(false);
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

  it("configures Cloudflare dual-mode auth, serviceProbe, and least-privilege ops bundles", () => {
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

    const workers = expandPresetBundles("cloudflare", ["workers-read"], { kind: "header" });
    expect(workers.auth.scopes).toEqual([]);
    expect(workers.paths.some((p) => matchApiPath(p, "/client/v4/accounts/acc_1/workers/workers"))).toBe(true);
    expect(workers.paths.some((p) => matchApiPath(p, "/client/v4/accounts/acc_1/workers/workers/my-worker"))).toBe(true);
    expect(workers.paths.some((p) => matchApiPath(p, "/client/v4/accounts/acc_1/d1/database"))).toBe(false);

    const accountsZones = expandPresetBundles("cloudflare", ["accounts-zones-read"]);
    expect(accountsZones.paths.some((p) => matchApiPath(p, "/client/v4/accounts"))).toBe(true);
    expect(accountsZones.paths.some((p) => matchApiPath(p, "/client/v4/zones"))).toBe(true);
    expect(accountsZones.paths.some((p) => matchApiPath(p, "/client/v4/accounts/acc_1/r2/buckets"))).toBe(false);

    const d1Query = expandPresetBundles("cloudflare", ["d1-query"]);
    expect(d1Query.methods).toEqual(["POST"]);
    expect(d1Query.paths.some((p) => matchApiPath(p, "/client/v4/accounts/acc_1/d1/database/db_1/query"))).toBe(true);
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

  it("validates keyless aws_oidc connections, derives AWS hosts, and expands AWS catalog bundles", () => {
    const aws = findProviderById("aws")!;
    expect(aws.category).toBe("developer");
    expect(aws.awsOidc).toMatchObject({ defaultRegion: "us-east-1", defaultAudience: "sts.amazonaws.com" });
    expect(aws.setup.awsOidc).toMatch(/^https:\/\//);

    for (const bundle of aws.bundles) {
      const expanded = expandPresetBundles("aws", [bundle.id]);
      expect(PageApiSchema.parse(expanded)).toEqual(expanded);
      expect(expanded.auth).toMatchObject({ type: "connection", name: "aws", scopes: [], tools: [] });
      if (bundle.allowedOperations) {
        expect(expanded.auth.allowedOperations).toHaveLength(1);
        expect(expanded.auth.allowedOperations![0]).toEqual({
          hosts: expanded.hosts,
          ...bundle.allowedOperations,
        });
      } else {
        expect(expanded.auth.allowedOperations).toBeUndefined();
      }
      expect(matchProviderByHosts(expanded.hosts)).toBe(aws);
      expect(ProjectApiSpecSchema.parse({ preset: "aws", bundles: [bundle.id] })).toEqual(expanded);
    }

    const regional = expandPresetBundles("aws", ["s3-read", "cost-explorer-read", "lambda-read"], {
      connectionName: "aws-prod",
      region: "eu-west-1",
    });
    expect(regional.hosts).toEqual([
      "s3.eu-west-1.amazonaws.com",
      "ce.us-east-1.amazonaws.com",
      "lambda.eu-west-1.amazonaws.com",
    ]);
    expect(regional.auth).toMatchObject({ type: "connection", name: "aws-prod", scopes: [], tools: [] });
    expect(regional.auth.allowedOperations).toEqual([
      expect.objectContaining({
        hosts: ["ce.us-east-1.amazonaws.com"],
        header: "X-Amz-Target",
        values: expect.arrayContaining(["AWSInsightsIndexService.GetCostAndUsage"]),
      }),
    ]);
    // S3 host is not restricted by Cost Explorer's rule, while CE enforces read-only targets
    expect(
      checkAllowedApiOperation(regional.auth.allowedOperations, {
        host: "s3.eu-west-1.amazonaws.com",
        headers: new Headers(),
        searchParams: new URLSearchParams(),
      }),
    ).toEqual({ allowed: true });
    expect(
      checkAllowedApiOperation(regional.auth.allowedOperations, {
        host: "ce.us-east-1.amazonaws.com",
        headers: new Headers({ "X-Amz-Target": "AWSInsightsIndexService.GetCostAndUsage" }),
        searchParams: new URLSearchParams(),
      }),
    ).toEqual({ allowed: true });
    expect(
      checkAllowedApiOperation(regional.auth.allowedOperations, {
        host: "ce.us-east-1.amazonaws.com",
        headers: new Headers({ "X-Amz-Target": "AWSInsightsIndexService.DeleteAnomalyMonitor" }),
        searchParams: new URLSearchParams(),
      }).allowed,
    ).toBe(false);

    // Every AWS POST / -read bundle enforces read-only operations and blocks mutating ops
    const dynamo = expandPresetBundles("aws", ["dynamodb-read"]);
    expect(
      checkAllowedApiOperation(dynamo.auth.allowedOperations, {
        host: "dynamodb.us-east-1.amazonaws.com",
        headers: new Headers({ "X-Amz-Target": "DynamoDB_20120810.GetItem" }),
        searchParams: new URLSearchParams(),
      }),
    ).toEqual({ allowed: true });
    for (const forbidden of ["DynamoDB_20120810.DeleteTable", "DynamoDB_20120810.PutItem", ""]) {
      expect(
        checkAllowedApiOperation(dynamo.auth.allowedOperations, {
          host: "dynamodb.us-east-1.amazonaws.com",
          headers: forbidden ? new Headers({ "X-Amz-Target": forbidden }) : new Headers(),
          searchParams: new URLSearchParams(),
        }).allowed,
      ).toBe(false);
    }

    const ec2 = expandPresetBundles("aws", ["ec2-read"]);
    expect(
      checkAllowedApiOperation(ec2.auth.allowedOperations, {
        host: "ec2.us-east-1.amazonaws.com",
        headers: new Headers({ "Content-Type": "application/x-www-form-urlencoded" }),
        searchParams: new URLSearchParams(),
        bodyText: "Action=DescribeInstances&Version=2016-11-15",
      }),
    ).toEqual({ allowed: true });
    expect(
      checkAllowedApiOperation(ec2.auth.allowedOperations, {
        host: "ec2.us-east-1.amazonaws.com",
        headers: new Headers({ "Content-Type": "application/x-www-form-urlencoded" }),
        searchParams: new URLSearchParams(),
        bodyText: "Action=TerminateInstances&InstanceId.1=i-123",
      }).allowed,
    ).toBe(false);
    // Reject duplicate Action parameter smuggling and protocol-switching headers
    expect(
      checkAllowedApiOperation(ec2.auth.allowedOperations, {
        host: "ec2.us-east-1.amazonaws.com",
        headers: new Headers({ "Content-Type": "application/x-www-form-urlencoded" }),
        searchParams: new URLSearchParams("Action=TerminateInstances"),
        bodyText: "Action=DescribeInstances",
      }).allowed,
    ).toBe(false);
    expect(
      checkAllowedApiOperation(ec2.auth.allowedOperations, {
        host: "ec2.us-east-1.amazonaws.com",
        headers: new Headers({ "X-Amz-Target": "DescribeInstances" }),
        searchParams: new URLSearchParams(),
        bodyText: "Action=DescribeInstances",
      }).allowed,
    ).toBe(false);

    const ecs = expandPresetBundles("aws", ["ecs-read"]);
    expect(
      checkAllowedApiOperation(ecs.auth.allowedOperations, {
        host: "ecs.us-east-1.amazonaws.com",
        headers: new Headers({ "X-Amz-Target": "AmazonEC2ContainerServiceV20141113.ListClusters" }),
        searchParams: new URLSearchParams(),
      }),
    ).toEqual({ allowed: true });
    expect(
      checkAllowedApiOperation(ecs.auth.allowedOperations, {
        host: "ecs.us-east-1.amazonaws.com",
        headers: new Headers({ "X-Amz-Target": "AmazonEC2ContainerServiceV20141113.DeleteCluster" }),
        searchParams: new URLSearchParams(),
      }).allowed,
    ).toBe(false);

    const cwLogs = expandPresetBundles("aws", ["cloudwatch-logs-read"]);
    expect(
      checkAllowedApiOperation(cwLogs.auth.allowedOperations, {
        host: "logs.us-east-1.amazonaws.com",
        headers: new Headers({ "X-Amz-Target": "Logs_20140328.DescribeLogGroups" }),
        searchParams: new URLSearchParams(),
      }),
    ).toEqual({ allowed: true });
    expect(
      checkAllowedApiOperation(cwLogs.auth.allowedOperations, {
        host: "logs.us-east-1.amazonaws.com",
        headers: new Headers({ "X-Amz-Target": "Logs_20140328.DeleteLogGroup" }),
        searchParams: new URLSearchParams(),
      }).allowed,
    ).toBe(false);

    const cwMetrics = expandPresetBundles("aws", ["cloudwatch-metrics-read"]);
    expect(
      checkAllowedApiOperation(cwMetrics.auth.allowedOperations, {
        host: "monitoring.us-east-1.amazonaws.com",
        headers: new Headers({ "Content-Type": "application/x-www-form-urlencoded" }),
        searchParams: new URLSearchParams(),
        bodyText: "Action=GetMetricData&Version=2010-08-01",
      }),
    ).toEqual({ allowed: true });
    expect(
      checkAllowedApiOperation(cwMetrics.auth.allowedOperations, {
        host: "monitoring.us-east-1.amazonaws.com",
        headers: new Headers({ "Content-Type": "application/x-www-form-urlencoded" }),
        searchParams: new URLSearchParams(),
        bodyText: "Action=DeleteAlarms&Version=2010-08-01",
      }).allowed,
    ).toBe(false);
    expect(() => expandPresetBundles("aws", ["s3-read"], { kind: "oauth2" })).toThrow(FlamingoError);
    expect(() => expandPresetBundles("aws", ["cost-explorer-read"], { region: "us-gov-west-1" })).toThrow(FlamingoError);

    // Derive hosts automatically with default audience & durationSeconds
    const parsed = ConnectionRegistrationSchema.parse({
      kind: "aws_oidc",
      roleArn: "arn:aws:iam::123456789012:role/ops/flamingo-reader",
      region: "us-west-2",
      services: ["s3", "ce", "logs", "s3"],
    });
    expect(parsed).toEqual({
      kind: "aws_oidc",
      roleArn: "arn:aws:iam::123456789012:role/ops/flamingo-reader",
      region: "us-west-2",
      services: ["s3", "ce", "logs"],
      durationSeconds: 900,
      audience: "sts.amazonaws.com",
      host: "s3.us-west-2.amazonaws.com",
      hosts: [
        "s3.us-west-2.amazonaws.com",
        "ce.us-east-1.amazonaws.com",
        "logs.us-west-2.amazonaws.com",
      ],
    });

    // Virtual-hosted S3 bucket host is allowed when s3 is in services
    expect(ConnectionRegistrationSchema.parse({
      kind: "aws_oidc",
      preset: "aws",
      roleArn: "arn:aws:iam::123456789012:role/s3-reader",
      region: "us-east-1",
      services: ["s3"],
      hosts: ["my-app-bucket.s3.us-east-1.amazonaws.com"],
      durationSeconds: 1800,
    })).toMatchObject({
      host: "my-app-bucket.s3.us-east-1.amazonaws.com",
      durationSeconds: 1800,
    });

    // Reject invalid ARNs, partitions, regions, services, durations, cross-service hosts, and SigV4 header overrides
    for (const badAws of [
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:user/bob", region: "us-east-1", services: ["s3"] },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::12345:role/short-acct", region: "us-east-1", services: ["s3"] },
      { kind: "aws_oidc", roleArn: "arn:aws-us-gov:iam::123456789012:role/gov", region: "us-east-1", services: ["s3"] },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:role/prod", region: "not_a_region", services: ["s3"] },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1", services: [] },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1", services: ["iam"] },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1", services: ["s3"], durationSeconds: 600 },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1", services: ["s3"], durationSeconds: 7200 },
      { kind: "aws_oidc", roleArn: "arn:aws-us-gov:iam::123456789012:role/gov", region: "us-gov-west-1", services: ["ce"] },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1", services: ["s3"], host: "ec2.us-east-1.amazonaws.com" },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1", services: ["s3"], host: "s3.eu-west-1.amazonaws.com" },
      { kind: "aws_oidc", roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1", services: ["s3"], defaultHeaders: { "X-Amz-Date": "20260101T000000Z" } },
      { kind: "header", preset: "aws", host: "s3.us-east-1.amazonaws.com", field: "Authorization" },
    ]) {
      expect(ConnectionRegistrationSchema.safeParse(badAws).success).toBe(false);
    }

    // Keyless aws_oidc create does not accept a static secret
    const validAwsReg = {
      kind: "aws_oidc",
      roleArn: "arn:aws:iam::123456789012:role/prod",
      region: "us-east-1",
      services: ["s3"],
    };
    expect(ConnectionChangeSchema.safeParse({ action: "create", name: "aws-prod", registration: validAwsReg }).success).toBe(true);
    expect(ConnectionChangeSchema.safeParse({ action: "create", name: "aws-prod", registration: validAwsReg, secret: "AKIA_STATIC" }).success).toBe(false);
  });
});

describe("API path permissions", () => {
  it("matches literal paths exactly and terminal wildcards at a segment boundary", () => {
    expect(matchApiPath("/v1/pages", "/v1/pages")).toBe(true);
    expect(matchApiPath("/v1/pages", "/v1/pages/1")).toBe(false);
    expect(matchApiPath("/", "/other")).toBe(false);
    for (const path of ["/v1/pages", "/v1/pages/", "/v1/pages/123", "/v1/pages/123/props"]) {
      expect(matchApiPath("/v1/pages/*", path)).toBe(true);
    }
    expect(matchApiPath("/v1/pages/*", "/v1/pagesOther")).toBe(false);
    expect(matchApiPath("/v1/pages*", "/v1/pages")).toBe(false);
  });

  it("uses exactly one segment per interior wildcard", () => {
    const pattern = "/repos/*/*/issues";
    expect(matchApiPath(pattern, "/repos/alice/demo/issues")).toBe(true);
    expect(matchApiPath(pattern + "/*", "/repos/alice/demo/issues/12/comments")).toBe(true);
    for (const path of ["/repos/demo/issues", "/repos/org/extra/demo/issues", "/repos/org/demo/issues/1"]) {
      expect(matchApiPath(pattern, path)).toBe(false);
    }
  });

  it.each(["..", ".", "a//b", "a\\b", "%2f", "%5C", "%2E%2e", "%252f", "%255c", "%252e", "a?b", "a#b", "a\nb"])(
    "rejects unsafe segments in either operand (%s)", segment => {
      const path = "/pages/" + segment + "/item";
      expect(matchApiPath("/*", path)).toBe(false);
      expect(matchApiPath(path, path)).toBe(false);
    },
  );
});

describe("DatabaseProjectManifestSchema APIs gatekeeperBinding & resourceTypes", () => {
  it("accepts gatekeeperBinding and resourceTypes on inline explicit and bundled apis", () => {
    const parsed = DatabaseProjectManifestSchema.parse({
      schemaVersion: 1,
      name: "ops-app",
      apis: {
        github: {
          name: "GitHub",
          hosts: ["api.github.com"],
          paths: ["/repos/*/*"],
          methods: ["GET"],
          auth: { type: "connection", name: "github" },
          gatekeeperBinding: "GITHUB",
          resourceTypes: [
            {
              kind: "repo",
              label: "Repository",
              pluralLabel: "Repositories",
              description: "Approved GitHub repository",
              idPattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$",
            },
          ],
        },
        cloudflare: {
          name: "Cloudflare",
          preset: "cloudflare",
          bundles: ["accounts-zones-read"],
          auth: { type: "connection", name: "cloudflare", kind: "header" },
          gatekeeperBinding: "CLOUDFLARE",
          resourceTypes: [{ kind: "zone", label: "Zone" }],
        },
      },
    });

    expect(typeof parsed.apis).toBe("object");
    if (typeof parsed.apis === "object" && parsed.apis !== null) {
      expect(parsed.apis.github?.gatekeeperBinding).toBe("GITHUB");
      expect(parsed.apis.github?.resourceTypes).toEqual([
        {
          kind: "repo",
          label: "Repository",
          pluralLabel: "Repositories",
          description: "Approved GitHub repository",
          idPattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$",
        },
      ]);
      expect(parsed.apis.cloudflare?.gatekeeperBinding).toBe("CLOUDFLARE");
      expect(parsed.apis.cloudflare?.resourceTypes).toEqual([{ kind: "zone", label: "Zone" }]);
    }
  });

  it.each(["DB", "CALLER", "APIS", "github", "1BAD", "BAD-NAME", ""])(
    "rejects invalid gatekeeperBinding '%s' on explicit, bundled, and PageApi schemas",
    (badName) => {
      const explicitRes = DatabaseProjectManifestSchema.safeParse({
        schemaVersion: 1,
        apis: {
          github: {
            hosts: ["api.github.com"],
            auth: { type: "connection", name: "github" },
            gatekeeperBinding: badName,
          },
        },
      });
      expect(explicitRes.success).toBe(false);

      const bundledRes = DatabaseProjectManifestSchema.safeParse({
        schemaVersion: 1,
        apis: {
          cloudflare: {
            preset: "cloudflare",
            bundles: ["accounts-zones-read"],
            gatekeeperBinding: badName,
          },
        },
      });
      expect(bundledRes.success).toBe(false);

      const pageApiRes = PageApiSchema.safeParse({
        hosts: ["api.github.com"],
        auth: { type: "connection", name: "github" },
        gatekeeperBinding: badName,
      });
      expect(pageApiRes.success).toBe(false);
    },
  );
});
