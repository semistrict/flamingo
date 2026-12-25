import { useEffect, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import type {
  ConnectionRegistration as Registration,
  DiscoveredOAuthMetadata,
  OAuthGrantType,
  OAuthTokenAuthMethod,
} from "@flamingo/protocol";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SelectField } from "../ui/select";
import { Switch } from "../ui/switch";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs";
import { whilePending } from "@/lib/pending.ts";

const TOKEN_AUTH_OPTIONS: ReadonlyArray<{ value: OAuthTokenAuthMethod; label: string }> = [
  { value: "client_secret_post", label: "Client secret in body (client_secret_post)" },
  { value: "client_secret_basic", label: "HTTP Basic header (client_secret_basic)" },
];

const TOKEN_BODY_OPTIONS: ReadonlyArray<{ value: "form" | "json"; label: string }> = [
  { value: "form", label: "Form-encoded (application/x-www-form-urlencoded)" },
  { value: "json", label: "JSON (application/json)" },
];

export interface OAuthFieldsProps {
  oauthApp?: Extract<Registration, { kind: "oauth2" }>;
  readOnly: boolean;
  grantType: OAuthGrantType;
  onGrantTypeChange: (next: OAuthGrantType) => void;
  onDiscoverIssuer?: (issuer: string) => Promise<DiscoveredOAuthMetadata>;
  resetToken: number;
}

export function OAuthFields({
  oauthApp,
  readOnly,
  grantType,
  onGrantTypeChange,
  onDiscoverIssuer,
  resetToken,
}: OAuthFieldsProps) {
  const [issuerInput, setIssuerInput] = useState(() => oauthApp?.issuer ?? "");
  const [authorizeUrl, setAuthorizeUrl] = useState(() => oauthApp?.authorizeUrl ?? "");
  const [tokenUrl, setTokenUrl] = useState(() => oauthApp?.tokenUrl ?? "");
  const [userInfoUrl, setUserInfoUrl] = useState(() => oauthApp?.userInfoUrl ?? "");
  const [refreshUrl, setRefreshUrl] = useState(() => oauthApp?.refreshUrl ?? "");
  const [pkceEnabled, setPkceEnabled] = useState(() => oauthApp?.pkce ?? true);
  const [tokenAuthMethod, setTokenAuthMethod] = useState<OAuthTokenAuthMethod>(
    () => oauthApp?.tokenAuthMethod ?? "client_secret_post",
  );
  const [tokenBodyFormat, setTokenBodyFormat] = useState<"form" | "json">(
    () => oauthApp?.tokenBodyFormat ?? "form",
  );
  const [discovering, setDiscovering] = useState(false);
  const [discoverSummary, setDiscoverSummary] = useState("");
  const [discoverError, setDiscoverError] = useState("");

  useEffect(() => {
    if (oauthApp) {
      setIssuerInput(oauthApp.issuer ?? "");
      setAuthorizeUrl(oauthApp.authorizeUrl ?? "");
      setTokenUrl(oauthApp.tokenUrl ?? "");
      setUserInfoUrl(oauthApp.userInfoUrl ?? "");
      setRefreshUrl(oauthApp.refreshUrl ?? "");
      setPkceEnabled(oauthApp.pkce ?? true);
      setTokenAuthMethod(oauthApp.tokenAuthMethod ?? "client_secret_post");
      setTokenBodyFormat(oauthApp.tokenBodyFormat ?? "form");
      return;
    }
    setIssuerInput("");
    setAuthorizeUrl("");
    setTokenUrl("");
    setUserInfoUrl("");
    setRefreshUrl("");
    setPkceEnabled(true);
    setTokenAuthMethod("client_secret_post");
    setTokenBodyFormat("form");
    setDiscoverSummary("");
    setDiscoverError("");
  }, [oauthApp, resetToken]);

  const isClientCreds = grantType === "client_credentials";

  async function handleDiscover() {
    if (!onDiscoverIssuer || discovering) return;
    const issuer = issuerInput.trim();
    if (!issuer) {
      setDiscoverError("Enter an HTTPS OIDC or OAuth 2.0 issuer URL first.");
      return;
    }
    setDiscoverError("");
    setDiscoverSummary("");
    await whilePending(setDiscovering, async () => {
      try {
        const meta = await onDiscoverIssuer(issuer);
        setIssuerInput(meta.issuer);
        if (meta.authorizeUrl) setAuthorizeUrl(meta.authorizeUrl);
        setTokenUrl(meta.tokenUrl);
        if (meta.userInfoUrl) setUserInfoUrl(meta.userInfoUrl);
        setPkceEnabled(meta.pkceSupported);
        if (
          meta.tokenAuthMethodsSupported?.includes("client_secret_basic") &&
          !meta.tokenAuthMethodsSupported?.includes("client_secret_post")
        ) {
          setTokenAuthMethod("client_secret_basic");
        } else if (meta.tokenAuthMethodsSupported?.includes("client_secret_post")) {
          setTokenAuthMethod("client_secret_post");
        }
        if (!meta.authorizeUrl && meta.grantTypesSupported?.includes("client_credentials")) {
          onGrantTypeChange("client_credentials");
        }
        const parts = [
          "Endpoints discovered",
          meta.pkceSupported ? "PKCE S256" : "No PKCE advertised",
          meta.scopesSupported.length ? `${meta.scopesSupported.length} scopes` : "",
        ].filter(Boolean);
        setDiscoverSummary(parts.join(" · "));
      } catch (err) {
        setDiscoverError((err as Error).message);
      }
    });
  }

  return (
    <div className="space-y-3 rounded-xl border border-border/80 bg-muted/20 p-3.5">
      <input type="hidden" name="grantType" value={grantType} />
      <input type="hidden" name="tokenAuthMethod" value={tokenAuthMethod} />
      <input type="hidden" name="tokenBodyFormat" value={tokenBodyFormat} />
      {!isClientCreds && <input type="hidden" name="pkce" value={pkceEnabled ? "true" : "false"} />}

      {!readOnly && (
        <div className="space-y-1.5">
          <span className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
            OAuth 2.0 Grant Type
          </span>
          <Tabs
            value={grantType}
            onValueChange={(next) => {
              if (next === "authorization_code" || next === "client_credentials") {
                onGrantTypeChange(next);
              }
            }}
            className="gap-0"
          >
            <TabsList className="w-full sm:w-fit">
              <TabsTrigger value="authorization_code" className="flex-1 text-xs sm:flex-initial">
                Authorization Code (per-user)
              </TabsTrigger>
              <TabsTrigger value="client_credentials" className="flex-1 text-xs sm:flex-initial">
                Client Credentials (M2M)
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <p className="text-xs text-muted-foreground">
            {isClientCreds
              ? "Exchanges client credentials for an org-level machine token cached and auto-refreshed by Flamingo — no per-user sign-in required."
              : "Each signed-in viewer authorizes their own account with the provider."}
          </p>
        </div>
      )}

      {/* Server-Side OIDC / OAuth 2.0 Discovery */}
      <div className="space-y-2 rounded-lg border border-border/75 bg-background/70 p-3">
        <label className="grid gap-1.5 text-xs font-medium">
          <span>OIDC / OAuth Issuer URL (optional — auto-fills endpoints)</span>
          <div className="flex gap-2">
            <Input
              type="url"
              name="issuer"
              value={issuerInput}
              onChange={(e) => setIssuerInput(e.target.value)}
              readOnly={readOnly}
              placeholder="https://auth.example.com"
              className="font-mono text-xs"
            />
            {!readOnly && onDiscoverIssuer && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={discovering || !issuerInput.trim()}
                onClick={() => void handleDiscover()}
                className="shrink-0"
              >
                {discovering ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Sparkles className="size-3.5" />
                )}
                <span>{discovering ? "Discovering…" : "Discover"}</span>
              </Button>
            )}
          </div>
        </label>
        {discoverSummary && (
          <p className="text-xs text-emerald-700 dark:text-emerald-300">{discoverSummary}</p>
        )}
        {discoverError && (
          <p role="alert" className="text-xs text-destructive">{discoverError}</p>
        )}
      </div>

      {!isClientCreds && (
        <label className="grid gap-1.5 text-sm font-medium">
          <span>Authorization URL</span>
          <Input
            type="url"
            name="authorizeUrl"
            required
            value={authorizeUrl}
            onChange={(e) => setAuthorizeUrl(e.target.value)}
            readOnly={readOnly}
            placeholder="https://api.example.com/oauth/authorize"
          />
        </label>
      )}

      <label className="grid gap-1.5 text-sm font-medium">
        <span>Token URL</span>
        <Input
          type="url"
          name="tokenUrl"
          required
          value={tokenUrl}
          onChange={(e) => setTokenUrl(e.target.value)}
          readOnly={readOnly}
          placeholder="https://api.example.com/oauth/token"
        />
      </label>

      {!isClientCreds && (
        <label className="grid gap-1.5 text-sm font-medium">
          <span>User info URL (optional)</span>
          <Input
            type="url"
            name="userInfoUrl"
            value={userInfoUrl}
            onChange={(e) => setUserInfoUrl(e.target.value)}
            readOnly={readOnly}
            placeholder="https://api.example.com/oauth/userinfo"
          />
        </label>
      )}

      <details className="space-y-3 text-sm">
        <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
          Advanced OAuth 2.0 options (optional)
        </summary>
        <div className="space-y-3 pt-1">
          <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="grid gap-1.5 text-xs font-medium">
              <span>Token authentication</span>
              <SelectField
                size="sm"
                value={tokenAuthMethod}
                onValueChange={setTokenAuthMethod}
                options={TOKEN_AUTH_OPTIONS}
                disabled={readOnly}
                aria-label="Token authentication method"
              />
            </div>
            <div className="grid gap-1.5 text-xs font-medium">
              <span>Token request format</span>
              <SelectField
                size="sm"
                value={tokenBodyFormat}
                onValueChange={setTokenBodyFormat}
                options={TOKEN_BODY_OPTIONS}
                disabled={readOnly}
                aria-label="Token request body format"
              />
            </div>
          </div>

          {!isClientCreds && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border/75 bg-background/60 px-3 py-2">
              <div>
                <div className="text-xs font-medium text-foreground">PKCE (S256)</div>
                <p className="text-[11px] text-muted-foreground">
                  Recommended by OAuth 2.1 for Authorization Code exchanges.
                </p>
              </div>
              <Switch
                checked={pkceEnabled}
                onCheckedChange={(checked) => setPkceEnabled(Boolean(checked))}
                disabled={readOnly}
                aria-label="Enable PKCE S256"
              />
            </div>
          )}

          <div className="grid gap-2.5 sm:grid-cols-2">
            <label className="grid gap-1.5 text-xs font-medium">
              <span>Refresh URL (optional)</span>
              <Input
                type="url"
                name="refreshUrl"
                value={refreshUrl}
                onChange={(e) => setRefreshUrl(e.target.value)}
                readOnly={readOnly}
                placeholder="Defaults to Token URL"
              />
            </label>
            <label className="grid gap-1.5 text-xs font-medium">
              <span>Scope separator (optional)</span>
              <Input
                name="scopeSeparator"
                defaultValue={oauthApp?.scopeSeparator ?? ""}
                readOnly={readOnly}
                maxLength={4}
                placeholder="Space (default)"
              />
            </label>
          </div>

          {isClientCreds ? (
            <label className="grid gap-1.5 text-xs font-medium">
              <span>Default scopes (optional)</span>
              <Input
                name="defaultScopes"
                defaultValue={oauthApp?.defaultScopes?.join(" ") ?? ""}
                readOnly={readOnly}
                placeholder="e.g. read:reports write:metrics"
              />
            </label>
          ) : (
            <div className="grid gap-2.5 sm:grid-cols-2">
              <label className="grid gap-1.5 text-xs font-medium">
                <span>Account identifier field</span>
                <Input
                  name="subjectField"
                  placeholder="sub"
                  defaultValue={oauthApp?.subjectField}
                  readOnly={readOnly}
                />
              </label>
              <label className="grid gap-1.5 text-xs font-medium">
                <span>Display label field</span>
                <Input
                  name="labelField"
                  placeholder="email"
                  defaultValue={oauthApp?.labelField}
                  readOnly={readOnly}
                />
              </label>
            </div>
          )}
        </div>
      </details>
    </div>
  );
}
