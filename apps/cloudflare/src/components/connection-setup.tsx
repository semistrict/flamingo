import { useState } from "react";
import { ExternalLink } from "lucide-react";
import type { ConnectionChange, ConnectionRegistration as Registration } from "@flamingo/protocol";
import type { ConnectionsDashboard } from "@/sites/connections";
import { CopyButton } from "./copy-button";
import { Input } from "./ui/input";
import { SelectField } from "./ui/select";

export type AccessRequest = ConnectionsDashboard["requests"][number];
export const kinds = { oauth2: "OAuth 2.0", header: "Header", query: "Query parameter" };
export const oauth = (kind: Registration["kind"]) => kind === "oauth2";
export const calendarHost = "calendarmcp.googleapis.com";

export function requestSummary(request: AccessRequest) {
  if (request.api.hosts[0] === calendarHost && request.tools.length === 1 && request.tools[0] === "list_events" &&
      request.scopes.length === 1 && request.scopes[0] === "https://www.googleapis.com/auth/calendar.events.readonly") {
    return "Read events from Google Calendar";
  }
  return request.api.methods.join(", ") + " · " + request.api.hosts[0];
}

export function Permissions({ api }: Pick<AccessRequest, "api">) {
  const { auth } = api;
  if (auth.type !== "connection") return null;
  return (
    <div className="space-y-2 rounded-lg border bg-muted/30 p-3 text-sm [overflow-wrap:anywhere]">
      <p className="font-medium">{api.methods.join(", ")} · {api.hosts[0]}</p>
      {api.paths.map(path => <code key={path} className="block text-xs">{path}</code>)}
      <p>{auth.tools.length ? "MCP tools · " + auth.tools.join(", ") + " (any arguments)" : "Any query parameters and request body"}</p>
      {auth.scopes.length > 0 && <p className="text-muted-foreground">OAuth scopes · {auth.scopes.join(", ")}</p>}
    </div>
  );
}

export function SecretInput({ label }: { label: string }) {
  return <label className="grid gap-1.5 text-sm font-medium">{label}
    <Input type="password" name="secret" required autoComplete="new-password" maxLength={8192} />
  </label>;
}

interface SetupProps {
  request?: AccessRequest;
  draft?: ConnectionChange;
  origin: string;
}

export function ConnectionSetup({ request, draft, origin }: SetupProps) {
  const registration = draft?.registration;
  const oauthApp = registration?.kind === "oauth2" ? registration : undefined;
  const host = registration?.host ?? request?.api.hosts[0];
  const calendar = host === calendarHost;
  const suggested = host?.endsWith(".googleapis.com") ? "google" : host === "api.github.com" ? "github" : "";
  const [preset, setPreset] = useState(registration ? oauthApp?.preset ?? "" : suggested);
  const [kind, setKind] = useState<Registration["kind"]>(
    registration?.kind ?? (suggested || request?.scopes.length ? "oauth2" : "header"),
  );
  const callback = origin + "/oauth/apis/callback";
  const provider = preset === "google" ? "Google" : preset === "github" ? "GitHub" : "your provider";
  const fixed = registration || (request && (calendar || request.scopes.length > 0));
  const custom = oauth(kind) && !preset;
  return <>
    {request || draft ? <>
      <input type="hidden" name="name" value={draft?.name ?? request?.name} />
      <input type="hidden" name="host" value={host} />
      <p className="text-sm [overflow-wrap:anywhere]">
        {draft?.name ?? request?.name} · <strong>{host}</strong>
      </p>
    </> : <label className="grid gap-1.5 text-sm font-medium">Connection name
      <Input name="name" required pattern="[a-zA-Z0-9_\-]{1,64}" placeholder="e.g. workspace-calendar" />
    </label>}
    {fixed ? <>
      <input type="hidden" name="kind" value={kind} />
      {registration && <p className="text-sm">Confirm the destination and {kinds[kind]} settings before entering your secret.</p>}
    </> :
      <fieldset className="flex flex-wrap gap-2">
        <legend className="mb-1.5 text-sm font-medium">Authentication</legend>
        {(Object.keys(kinds) as Registration["kind"][]).map(k =>
          <label key={k} className="flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm has-checked:border-primary has-checked:bg-primary/10">
            <input type="radio" name="kind" value={k} checked={kind === k} onChange={() => setKind(k)} className="accent-primary" />
            {kinds[k]}
          </label>
        )}
      </fieldset>}
    {oauth(kind) && (registration || (request && suggested) ?
      <input type="hidden" name="preset" value={preset} /> :
      !request && <div className="grid gap-1.5 text-sm font-medium">
        <span>OAuth provider</span>
        <SelectField
          name="preset"
          aria-label="OAuth provider"
          value={preset}
          onValueChange={setPreset}
          options={[
            { value: "", label: "Custom" },
            { value: "google", label: "Google" },
            { value: "github", label: "GitHub" },
          ]}
        />
      </div>)}
    {!request && !draft && <label className="grid gap-1.5 text-sm font-medium">API hostname
      <Input key={kind + preset} name="host" required defaultValue={oauth(kind) && preset === "github" ? "api.github.com" : ""}
        placeholder={oauth(kind) && preset === "google" ? calendarHost : "api.example.com"} readOnly={oauth(kind) && preset === "github"} />
    </label>}
    {custom && <>
      <p className="text-xs text-muted-foreground">Use HTTPS endpoints on the API host. Without user info, disconnect before authorizing another account or adding scopes.</p>
      {([["authorizeUrl", "Authorization URL"], ["tokenUrl", "Token URL"], ["userInfoUrl", "User info URL (optional)"]] as const).map(([key, label]) =>
        <label key={key} className="grid gap-1.5 text-sm font-medium">{label}
          <Input type="url" name={key} required={key !== "userInfoUrl"} defaultValue={oauthApp?.[key]} readOnly={!!registration} />
        </label>
      )}
      <details className="space-y-2 text-sm">
        <summary className="cursor-pointer">User info fields</summary>
        <label className="grid gap-1.5">Account identifier<Input name="subjectField" placeholder="sub" defaultValue={oauthApp?.subjectField} readOnly={!!registration} /></label>
        <label className="grid gap-1.5">Display label<Input name="labelField" placeholder="email" defaultValue={oauthApp?.labelField} readOnly={!!registration} /></label>
      </details>
    </>}
    {oauth(kind) && <div className="space-y-3 rounded-lg border bg-muted/30 p-3 text-sm">
      {!custom && <>
        <p>1. {calendar && "Enable the Calendar API and MCP service. "}Create a {provider} OAuth {preset === "google" ? "web application" : "app"}{calendar && " for an AI-powered agent"}.</p>
        <a className="inline-flex items-center gap-1 font-medium text-primary hover:underline" target="_blank" rel="noopener noreferrer"
          href={calendar ? "https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server"
            : preset === "google" ? "https://console.cloud.google.com/auth/clients" : "https://github.com/settings/applications/new"}>
          Open {provider} setup <ExternalLink className="size-3.5" />
        </a>
      </>}
      <p>{!custom && "2. "}Add this {preset === "google" ? "authorized redirect URI" : "callback URL"}.</p>
      <div className="flex flex-wrap items-center gap-2 rounded-md border bg-background p-2">
        <code className="min-w-0 flex-1 text-xs [overflow-wrap:anywhere]">{callback}</code>
        <CopyButton value={callback} />
      </div>
      {!custom && <p>3. Enter the credentials from {provider} below.</p>}
    </div>}
    <label className="grid gap-1.5 text-sm font-medium">
      {oauth(kind) ? "Client ID" : kind === "header" ? "Header name" : "Query parameter name"}
      <Input key={kind + preset} name="field" required defaultValue={registration ? registration.kind === "oauth2" ? registration.clientId : registration.field : kind === "header" ? "Authorization" : ""} readOnly={!!registration} autoComplete="off" />
    </label>
    <SecretInput key={kind + preset} label={oauth(kind) ? "Client secret" : kind === "header" ? "Header value, including any Bearer prefix" : "API key"} />
    <p className="text-xs text-muted-foreground">Only you can manage this connection until you add another maintainer.
      {oauth(kind) && " Each viewer connects their own account."}</p>
  </>;
}
