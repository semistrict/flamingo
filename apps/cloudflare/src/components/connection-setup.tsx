import { useState } from "react";
import { ExternalLink } from "lucide-react";
import type { Registration } from "@/dos/connections";
import type { ConnectionsDashboard } from "@/sites/connections";
import { CopyButton } from "./copy-button";
import { Input } from "./ui/input";

export type AccessRequest = ConnectionsDashboard["requests"][number];
export const kinds = { google: "Google OAuth", github: "GitHub OAuth", header: "Header", query: "Query parameter" };
export const oauth = (kind: Registration["kind"]) => kind === "google" || kind === "github";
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

export function ConnectionSetup({ request, origin }: { request?: AccessRequest; origin: string }) {
  const host = request?.api.hosts[0];
  const calendar = host === calendarHost;
  const [kind, setKind] = useState<Registration["kind"]>(
    host?.endsWith(".googleapis.com") ? "google" : host === "api.github.com" ? "github" : "header",
  );
  const callback = origin + "/oauth/apis/callback";
  const provider = kind === "google" ? "Google" : "GitHub";
  const fixed = request && (calendar || request.scopes.length > 0) && oauth(kind);
  return <>
    {request ? <>
      <input type="hidden" name="name" value={request.name} />
      <input type="hidden" name="host" value={host} />
      <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
        {request.name} · {host}
      </p>
    </> : <label className="grid gap-1.5 text-sm font-medium">Connection name
      <Input name="name" required pattern="[a-zA-Z0-9_\-]{1,64}" placeholder="e.g. workspace-calendar" />
    </label>}
    {fixed ? <input type="hidden" name="kind" value={kind} /> :
      <fieldset className="grid grid-cols-2 gap-2">
        <legend className="mb-1.5 text-sm font-medium">Authentication</legend>
        {(Object.keys(kinds) as Registration["kind"][]).map(k =>
          <label key={k} className="flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm has-checked:border-primary has-checked:bg-primary/10">
            <input type="radio" name="kind" value={k} checked={kind === k} onChange={() => setKind(k)} className="accent-primary" />
            {kinds[k]}
          </label>
        )}
      </fieldset>}
    {!request && <label className="grid gap-1.5 text-sm font-medium">API hostname
      <Input key={kind} name="host" required defaultValue={kind === "github" ? "api.github.com" : ""}
        placeholder={kind === "google" ? calendarHost : "api.example.com"} readOnly={kind === "github"} />
    </label>}
    {oauth(kind) && <div className="space-y-3 rounded-lg border bg-muted/30 p-3 text-sm">
      <p>1. {calendar && "Enable the Calendar API and MCP service. "}Create a {provider} OAuth {kind === "google" ? "web application" : "app"}{calendar && " for an AI-powered agent"}.</p>
      <a className="inline-flex items-center gap-1 font-medium text-primary hover:underline" target="_blank" rel="noopener noreferrer"
        href={calendar ? "https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server"
          : kind === "google" ? "https://console.cloud.google.com/auth/clients" : "https://github.com/settings/applications/new"}>
        Open {provider} setup <ExternalLink className="size-3.5" />
      </a>
      <p>2. Add this {kind === "google" ? "authorized redirect URI" : "callback URL"}.</p>
      <div className="flex flex-wrap items-center gap-2 rounded-md border bg-background p-2">
        <code className="min-w-0 flex-1 text-xs [overflow-wrap:anywhere]">{callback}</code>
        <CopyButton value={callback} />
      </div>
      <p>3. Enter the credentials from {provider} below.</p>
    </div>}
    <label className="grid gap-1.5 text-sm font-medium">
      {oauth(kind) ? "Client ID" : kind === "header" ? "Header name" : "Query parameter name"}
      <Input key={kind} name="field" required defaultValue={kind === "header" ? "Authorization" : ""} autoComplete="off" />
    </label>
    <SecretInput key={kind} label={oauth(kind) ? "Client secret" : kind === "header" ? "Header value, including any Bearer prefix" : "API key"} />
    <p className="text-xs text-muted-foreground">Only you can manage this connection until you add another maintainer.
      {oauth(kind) && " Each viewer connects their own account."}</p>
  </>;
}
