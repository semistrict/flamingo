import { useCallback, useEffect, useState, type FormEvent } from "react";
import { CalendarDays, CircleUserRound, ExternalLink, Loader2, Plug, Plus, RotateCw, Users } from "lucide-react";
import type { ConnectionChange } from "@flamingo/protocol";
import type { PublicSessionUser } from "@/server/console-fns";
import type { ConnectionsDashboard } from "@/sites/connections";
import { consoleApiError } from "@/lib/api-error";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "./ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { toastManager } from "./ui/toast";
import {
  calendarHost, ConnectionSetup, kinds, oauth, Permissions, requestSummary, SecretInput, type AccessRequest,
} from "./connection-setup";

type Connection = ConnectionsDashboard["connections"][number];
type Members = ConnectionsDashboard["members"];
type Action =
  | { action: "create"; request?: AccessRequest; draft?: ConnectionChange }
  | { action: "grant"; connection: Connection; request: AccessRequest }
  | { action: "disconnect"; account: ConnectionsDashboard["accounts"][number] }
  | { action: "revoke"; connection: Connection; grant: Connection["grants"][number] }
  | { action: "rotate" | "maintainers" | "suspend" | "resume"; connection: Connection };

const labels = {
  create: "Create connection", grant: "Approve access", disconnect: "Disconnect account",
  revoke: "Revoke access", rotate: "Replace secret", maintainers: "Save maintainers",
  suspend: "Suspend connection", resume: "Resume connection",
};
const row = "flex flex-wrap items-center justify-between gap-3";
const subtle = "text-sm text-muted-foreground [overflow-wrap:anywhere]";

async function call<T>(session: PublicSessionUser, body?: FormData, query = "", signal?: AbortSignal): Promise<T> {
  const headers = new Headers({ Accept: "application/json" });
  if (session.sessionId) headers.set("X-Flamingo-Session-Id", session.sessionId);
  const result = await fetch("/v1/orgs/" + encodeURIComponent(session.orgId) + "/connections" + query, {
    headers, method: body ? "POST" : "GET", body, signal,
  });
  const data = await result.json();
  if (!result.ok) throw new Error(consoleApiError(data, result.status).message);
  return data as T;
}

function Maintainers({ session, members, connection }: { session: PublicSessionUser; members: Members; connection: Connection }) {
  const [selected, setSelected] = useState(connection.maintainers);
  const [search, setSearch] = useState("");
  const [options, setOptions] = useState<Members>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    call<Members>(session, undefined, "?members", controller.signal).then(setOptions).catch(e => {
      if (!controller.signal.aborted) setError(e.message);
    });
    return () => controller.abort();
  }, [session]);
  const choices = new Map(options?.map(m => [m.id, m.label]));
  for (const m of members) if (connection.maintainers.includes(m.id)) choices.set(m.id, m.label);
  const filtered = [...choices].filter(([, label]) => label.toLowerCase().includes(search.trim().toLowerCase()));
  return <>
    <Input type="search" placeholder="Search members" aria-label="Search members" value={search} onChange={e => setSearch(e.target.value)} />
    <input type="hidden" name="members" value={selected.join(",")} />
    <div className="max-h-56 overflow-y-auto">
      {filtered.map(([id, label]) =>
        <label key={id} className="flex cursor-pointer items-center gap-3 rounded-md p-2 text-sm hover:bg-muted">
          <input type="checkbox" className="accent-primary" checked={selected.includes(id)}
            onChange={e => setSelected(e.target.checked ? [...selected, id] : selected.filter(x => x !== id))} />
          {label}
        </label>
      )}
      {options && !filtered.length && <p className={subtle}>No matching members.</p>}
      {!options && !error && <p className={subtle}>Loading members…</p>}
      {error && <p role="alert">{error}</p>}
    </div>
    {!selected.includes(session.userId) && <p className="text-sm text-warning">Saving will remove your management access.</p>}
  </>;
}

export function ConnectionsPanel({ session, origin }: { session: PublicSessionUser; origin: string }) {
  const [data, setData] = useState<ConnectionsDashboard>();
  const [edit, setEdit] = useState<Action>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [error, setError] = useState("");
  const refresh = useCallback(async (signal?: AbortSignal) => {
    setFailure("");
    try {
      const fresh = await call<ConnectionsDashboard>(session, undefined, "", signal);
      if (!signal?.aborted) setData(fresh);
      return fresh;
    } catch (e) {
      if (!signal?.aborted) setFailure((e as Error).message);
    }
  }, [session]);
  useEffect(() => {
    const controller = new AbortController();
    const token = new URLSearchParams(location.hash.slice(1)).get("draft");
    void refresh(controller.signal).then(async fresh => {
      if (!fresh || !token || controller.signal.aborted) return;
      try {
        const draft = await call<ConnectionChange>(session, undefined, "?draft=" + encodeURIComponent(token), controller.signal);
        if (controller.signal.aborted) return;
        if (draft.action === "create") setEdit({ action: "create", draft });
        else {
          const connection = fresh.connections.find(c => c.name === draft.name && c.manages && c.revision === draft.revision);
          if (!connection) throw new Error("Connection changed. Request a new link.");
          setEdit({ action: "rotate", connection });
        }
        history.replaceState(history.state, "", location.pathname + location.search);
      } catch (e) {
        if (!controller.signal.aborted) setFailure((e as Error).message);
      }
    });
    return () => controller.abort();
  }, [refresh, session]);

  function open(next?: Action) {
    setError("");
    setEdit(next);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!edit || busy) return;
    const body = new FormData(event.currentTarget);
    body.set("uid", session.userId);
    body.set("action", edit.action);
    if ("connection" in edit) {
      body.set("name", edit.connection.name);
      body.set("revision", edit.connection.revision);
    }
    if (edit.action === "disconnect") body.set("name", edit.account.app);
    if (edit.action === "revoke") body.set("grant", edit.grant.grant_key);
    if (edit.action === "grant") {
      const { db, alias, generation } = edit.request;
      body.set("db", db);
      body.set("alias", alias);
      body.set("generation", generation);
    }
    setBusy(true);
    setError("");
    try {
      await call(session, body);
      open();
      const fresh = await refresh();
      if (edit.action === "create" && edit.request) {
        const connection = fresh?.connections.find(c => c.name === edit.request?.name && c.manages);
        const request = fresh?.requests.find(r => r.db === edit.request?.db && r.alias === edit.request.alias && r.name === connection?.name);
        if (connection && request) return open({ action: "grant", request, connection });
      }
      toastManager.add({ title: edit.action === "grant" ? "Access approved for " + edit.request.title : "Connections updated", type: "success" });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const calendar = edit?.action === "create" && edit.request?.api.hosts[0] === calendarHost;
  return <>
    <div className={row}>
      <div>
        <h2 className="text-xl font-semibold tracking-tight">Connections</h2>
        <p className={subtle}>Manage which databases can use external services.</p>
      </div>
      <Button variant="outline" disabled={busy} onClick={() => open({ action: "create" })}><Plus />New connection</Button>
    </div>
    {(failure || data?.incomplete) && <div role="alert" className={row}>
      <p className={subtle}>{failure || "Some database requests could not be loaded."}</p>
      <Button variant="outline" size="sm" onClick={() => void refresh()}><RotateCw />Retry</Button>
    </div>}
    {!data && !failure && <div role="status" className="flex items-center gap-2 text-sm"><Loader2 className="size-4 animate-spin" />Loading connections…</div>}
    {data && <>
      {data.requests.length > 0 && <Card>
        <CardTitle className="flex items-center gap-2">Database requests <Badge variant="secondary">{data.requests.length}</Badge></CardTitle>
        {data.requests.map(r => {
          const c = data.connections.find(item => item.name === r.name);
          const isCalendar = r.api.hosts[0] === calendarHost;
          const Icon = isCalendar ? CalendarDays : Plug;
          return <div key={r.db + "/" + r.alias} className={row + " border-t pt-4"}>
            <div className="flex min-w-0 items-center gap-3">
              <span className="rounded-lg bg-primary/10 p-2.5 text-primary"><Icon className="size-5" /></span>
              <div className="min-w-0">
                <h3 className="font-medium [overflow-wrap:anywhere]">{r.title}</h3>
                <p className={subtle}>{requestSummary(r)}</p>
              </div>
            </div>
            {!r.registered ? <Button disabled={busy} onClick={() => open({ action: "create", request: r })}>
              {isCalendar ? "Set up Google Calendar" : "Set up connection"}
            </Button> : c?.manages && !c.suspended ?
              <Button disabled={busy} onClick={() => open({ action: "grant", request: r, connection: c })}>Review access</Button> :
              <Badge variant="outline">{c?.suspended ? "Suspended" : "Awaiting maintainer"}</Badge>}
          </div>;
        })}
      </Card>}
      {data.connections.map(c => <Card key={c.name}>
        <CardHeader>
          <div className={row}>
            <CardTitle className="flex min-w-0 items-center gap-2 [overflow-wrap:anywhere]">
              <Plug className="size-4 shrink-0 text-primary" />{c.name}
            </CardTitle>
            <Badge variant={c.suspended ? "destructive" : "success"}>{c.suspended ? "Suspended" : "Active"}</Badge>
          </div>
          <CardDescription className="break-all">{kinds[c.registration.kind]} · {c.registration.host}</CardDescription>
          <p className={subtle}>Maintained by {data.members.filter(m => c.maintainers.includes(m.id)).map(m => m.label).join(", ")}</p>
        </CardHeader>
        {!c.grants.length && <p className={subtle}>No databases approved yet.</p>}
        {c.grants.map(g => <div key={g.grant_key} className={row + " border-t pt-3"}>
          <details className="min-w-0 flex-auto space-y-2 text-sm">
            <summary className="cursor-pointer font-medium [overflow-wrap:anywhere]">{g.title} · {g.alias}
              {!g.current && " · Request unavailable"}
            </summary>
            <Permissions api={g.api} />
            <p className={subtle}>{g.automated ? "Automation allowed" : "Personal sessions only"}</p>
          </details>
          {g.hasSite && g.current && !c.suspended && <Button size="sm" variant="outline" nativeButton={false}
            render={<a href={"/sites/" + session.orgId + "/" + g.db + "/"} />}>Open site <ExternalLink /></Button>}
          {c.manages && <Button disabled={busy} size="sm" variant="ghost" onClick={() => open({ action: "revoke", connection: c, grant: g })}>Revoke</Button>}
        </div>)}
        <div className="flex flex-wrap gap-2 border-t pt-3">
          {c.manages && <>
            <Button disabled={busy} size="sm" variant="outline" onClick={() => open({ action: "maintainers", connection: c })}><Users />Maintainers</Button>
            <Button disabled={busy} size="sm" variant="outline" onClick={() => open({ action: "rotate", connection: c })}>Replace secret</Button>
          </>}
          {(!c.suspended || c.manages) && <Button disabled={busy} size="sm" variant="ghost" onClick={() => open({ action: c.suspended ? "resume" : "suspend", connection: c })}>
            {c.suspended ? "Resume" : "Suspend"}
          </Button>}
        </div>
      </Card>)}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><CircleUserRound className="size-4 text-primary" />Your accounts</CardTitle>
          <CardDescription>{data.accounts.length ? "Disconnecting removes access for all databases in this organization." :
            "When you connect an account from a site, it will appear here."}</CardDescription>
        </CardHeader>
        {data.accounts.map(account => <div key={account.app} className={row}>
          <p className="text-sm [overflow-wrap:anywhere]">{account.label} · {account.app}</p>
          <Button disabled={busy} size="sm" variant="outline" onClick={() => open({ action: "disconnect", account })}>Disconnect</Button>
        </div>)}
      </Card>
    </>}
    <Dialog open={!!edit} onOpenChange={value => { if (!value && !busy) open(); }}>
      {edit && <DialogContent className="w-[min(94vw,570px)] overflow-hidden p-0 sm:p-0">
        <form className="flex min-h-0 min-w-0 flex-col [overflow-wrap:anywhere]" onSubmit={submit}>
          <div className="grid min-h-0 gap-4 overflow-y-auto p-5 sm:p-6">
            <DialogHeader className="pr-5">
              <DialogTitle>{calendar ? "Set up Google Calendar" : edit.action === "maintainers" ? "Manage maintainers" :
                edit.action === "grant" ? "Review access for " + edit.request.title : labels[edit.action]}</DialogTitle>
              <DialogDescription>
                {edit.action === "create" && (edit.request ? "Set up the connection for " + edit.request.title + ", then review its access." :
                  "Register a service key or an OAuth application for your organization.")}
                {edit.action === "grant" && requestSummary(edit.request) + " via " + edit.connection.name + " (" + edit.request.alias + ")."}
                {edit.action === "disconnect" && "Remove " + edit.account.label + " from all databases using " + edit.account.app + " in this organization?"}
                {edit.action === "rotate" && "Replace the credential for " + edit.connection.name + " on " + edit.connection.registration.host + " across all approved databases."}
                {edit.action === "maintainers" && "Maintainers can replace the secret, approve databases and change who manages " + edit.connection.name + "."}
                {edit.action === "suspend" && "Pause access to " + edit.connection.name + " for every database until a maintainer resumes it?"}
                {edit.action === "resume" && "Restore access to " + edit.connection.name + " for all approved databases?"}
                {edit.action === "revoke" && "Remove access to " + edit.connection.name + " for " + edit.grant.title + " (" + edit.grant.alias + ")?"}
              </DialogDescription>
            </DialogHeader>
            {edit.action === "create" && <ConnectionSetup request={edit.request} draft={edit.draft} origin={origin} />}
            {edit.action === "rotate" && <SecretInput label="New secret" />}
            {edit.action === "maintainers" && data && <Maintainers session={session} members={data.members} connection={edit.connection} />}
            {edit.action === "grant" && <>
              <Permissions api={edit.request.api} />
              <p className={subtle}>Database owners can change pages and rules and store returned data.</p>
              {oauth(edit.connection.registration.kind) ? <p className="text-sm">Each viewer must also authorize their own account from the site.</p> :
                <label className="flex items-start gap-2 text-sm"><input className="mt-1 accent-primary" type="checkbox" name="automated" value="yes" />
                  Also allow agents, service callers and trusted server bindings to use this key</label>}
            </>}
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          </div>
          <DialogFooter className="shrink-0 flex-wrap border-t p-4 sm:px-6">
            <Button type="button" variant="ghost" disabled={busy} onClick={() => open()}>Cancel</Button>
            <Button type="submit" disabled={busy} variant={["revoke", "suspend", "disconnect"].includes(edit.action) ? "destructive" : "default"}>
              {busy && <Loader2 className="animate-spin" />}
              {edit.action === "create" && edit.request ? "Create and review access" : labels[edit.action]}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>}
    </Dialog>
  </>;
}
