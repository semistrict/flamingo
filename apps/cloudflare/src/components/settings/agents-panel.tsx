import { useEffect, useRef, useState, type FormEvent } from "react";
import { Bot, Loader2, Trash2 } from "lucide-react";
import type { ConsoleBouncerClient } from "@/server/console-fns.ts";
import { CopyableId } from "@/components/copyable-id";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toastManager } from "@/components/ui/toast";
import { formatApiError } from "@/lib/api-error.ts";
import {
  buildSessionHeaders,
  StatusBannerAlert,
  type StatusBanner,
} from "./status-banner";
import { withCleanup } from "@/lib/pending.ts";

export interface AgentsPanelProps {
  sessionId?: string | null;
  initialAgents: ConsoleBouncerClient[];
  bouncerClientsError?: string | null;
  trackRequest: <T>(fn: () => Promise<T>) => Promise<T>;
}

export function AgentsPanel({
  sessionId,
  initialAgents,
  bouncerClientsError,
  trackRequest,
}: AgentsPanelProps) {
  const [agents, setAgents] = useState(initialAgents);
  useEffect(() => {
    setAgents(initialAgents);
  }, [initialAgents]);

  const [newAgentIds, setNewAgentIds] = useState<Set<string>>(() => new Set());
  const [agentName, setAgentName] = useState("");
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [agentStatus, setAgentStatus] = useState<StatusBanner | null>(null);
  const [mintingClientId, setMintingClientId] = useState<string | null>(null);
  const [agentTokenStatus, setAgentTokenStatus] = useState<StatusBanner | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ConsoleBouncerClient | null>(null);
  const [revokingClientId, setRevokingClientId] = useState<string | null>(null);

  const sessionSecretsRef = useRef(new Map<string, string>());
  const sessionHeaders = buildSessionHeaders(sessionId);

  async function handleRegisterAgent(e: FormEvent) {
    e.preventDefault();
    const trimmed = agentName.trim();
    if (!trimmed || creatingAgent) return;

    setCreatingAgent(true);
    setAgentStatus({
      kind: "default",
      title: `Registering "${trimmed}"…`,
      detail: "Creating confidential OAuth 2.1 client and minting signed bearer token.",
    });

    await trackRequest(async () => {
      await withCleanup(async () => {
        try {
          const res = await fetch("/api/console/agents", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...sessionHeaders },
            body: JSON.stringify({ name: trimmed, kind: "coding", scopes: ["*"] }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            const msg = formatApiError(data, res.status);
            setAgentStatus({ kind: "destructive", title: "Agent registration failed", detail: msg });
            toastManager.add({
              title: "Agent registration failed",
              description: msg,
              type: "error",
            });
            return;
          }
          const created = data as {
            clientId: string;
            clientSecret: string;
            name: string;
            kind: string;
            scopes: string[];
            accessToken: string;
            tokenEndpoint: string;
            resource: string;
            orgId?: string | null;
          };
          sessionSecretsRef.current.set(created.clientId, created.clientSecret);
          setAgentName("");
          setAgents((prev) => [
            {
              client_id: created.clientId,
              client_name: created.name,
              client_type: "confidential",
              org_id: created.orgId ?? null,
              scopes: created.scopes,
              scope: created.scopes.join(" "),
              agent_name: created.name,
              agent_kind: created.kind,
            },
            ...prev,
          ]);
          setNewAgentIds((prev) => new Set(prev).add(created.clientId));

          const detail = [
            created.accessToken,
            "",
            `client_id=${created.clientId}`,
            `client_secret=${created.clientSecret}`,
            `token_endpoint=${created.tokenEndpoint}`,
            `resource=${created.resource}`,
          ].join("\n");

          setAgentStatus({
            kind: "success",
            title: `Registered "${created.name}" & minted bearer token`,
            detail,
            copyValue: created.accessToken,
            copyLabel: "Copy Token",
          });
          toastManager.add({
            title: `Registered "${created.name}"`,
            description: created.clientId,
            type: "success",
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Network error";
          setAgentStatus({ kind: "destructive", title: "Agent registration failed", detail: msg });
          toastManager.add({ title: "Network error", description: msg, type: "error" });
        }
      }, () => {
        setCreatingAgent(false);
      });
    });
  }

  async function handleMintToken(clientId: string) {
    if (mintingClientId) return;
    setMintingClientId(clientId);
    const cachedSecret = sessionSecretsRef.current.get(clientId);
    setAgentTokenStatus({
      kind: "default",
      title: cachedSecret
        ? `Minting bearer token for ${clientId}…`
        : `Rotating secret & minting bearer token for ${clientId}…`,
    });

    await trackRequest(async () => {
      await withCleanup(async () => {
        try {
          const res = await fetch(
            `/api/console/agents/${encodeURIComponent(clientId)}/token`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json", ...sessionHeaders },
              body: JSON.stringify(cachedSecret ? { clientSecret: cachedSecret } : {}),
            },
          );
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            const msg = formatApiError(data, res.status);
            setAgentTokenStatus({
              kind: "destructive",
              title: "Failed to mint bearer token",
              detail: msg,
            });
            toastManager.add({ title: "Mint token failed", description: msg, type: "error" });
            return;
          }
          const minted = data as {
            clientId: string;
            clientSecret?: string;
            rotated?: boolean;
            accessToken: string;
            tokenEndpoint: string;
            resource: string;
          };
          if (minted.clientSecret) {
            sessionSecretsRef.current.set(minted.clientId, minted.clientSecret);
          }
          const detail = [
            minted.accessToken,
            "",
            `client_id=${minted.clientId}`,
            ...(minted.clientSecret ? [`client_secret=${minted.clientSecret}`] : []),
            `token_endpoint=${minted.tokenEndpoint}`,
            `resource=${minted.resource}`,
          ].join("\n");

          setAgentTokenStatus({
            kind: "success",
            title: minted.rotated
              ? `Rotated secret & minted bearer token for ${clientId}`
              : `Minted fresh bearer token for ${clientId}`,
            detail,
            copyValue: minted.accessToken,
            copyLabel: "Copy Token",
          });
          toastManager.add({ title: `Bearer token minted for ${clientId}`, type: "success" });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Network error";
          setAgentTokenStatus({
            kind: "destructive",
            title: "Failed to mint bearer token",
            detail: msg,
          });
          toastManager.add({ title: "Network error", description: msg, type: "error" });
        }
      }, () => {
        setMintingClientId(null);
      });
    });
  }

  async function confirmRevokeAgent() {
    if (!revokeTarget) return;
    const target = revokeTarget;
    setRevokingClientId(target.client_id);

    await trackRequest(async () => {
      await withCleanup(async () => {
        try {
          const res = await fetch(
            `/api/console/agents/${encodeURIComponent(target.client_id)}`,
            { method: "DELETE", headers: sessionHeaders },
          );
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            const msg = formatApiError(data, res.status);
            toastManager.add({ title: "Revoke failed", description: msg, type: "error" });
            return;
          }
          sessionSecretsRef.current.delete(target.client_id);
          setAgents((prev) => prev.filter((a) => a.client_id !== target.client_id));
          setRevokeTarget(null);
          toastManager.add({
            title: `Revoked ${target.agent_name ?? target.client_name}`,
            description: target.client_id,
            type: "success",
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Network error";
          toastManager.add({ title: "Network error", description: msg, type: "error" });
        }
      }, () => {
        setRevokingClientId(null);
      });
    });
  }

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Bot className="size-4 text-primary" />
            Register Agent
          </CardTitle>
          <CardDescription>
            Create a confidential OAuth 2.1 client in Bouncer and mint a signed bearer token for{" "}
            <code className="font-mono text-xs">/mcp</code>.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <form onSubmit={handleRegisterAgent} className="flex flex-wrap items-center gap-2">
            <Input
              value={agentName}
              onChange={(e) => setAgentName(e.target.value)}
              placeholder="pi-agent"
              required
              disabled={creatingAgent}
              className="min-w-0 flex-1 basis-44"
            />
            <Button type="submit" disabled={creatingAgent}>
              {creatingAgent ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Creating…</span>
                </>
              ) : (
                <span>Register &amp; Mint Token</span>
              )}
            </Button>
          </form>
          {agentStatus && <StatusBannerAlert banner={agentStatus} />}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Bot className="size-4 text-primary" />
            Registered Agents ({agents.length})
          </CardTitle>
          <CardDescription>
            Mint fresh MCP bearer tokens or revoke static agent clients.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {agentTokenStatus && <StatusBannerAlert banner={agentTokenStatus} />}

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Agent / Client ID</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>Scopes</TableHead>
                <TableHead>Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {agents.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={4} className="text-muted-foreground">
                    {bouncerClientsError ??
                      "No agent clients registered yet. Register one above to get OAuth 2.1 credentials."}
                  </TableCell>
                </TableRow>
              ) : (
                agents.map((client) => {
                  const isMinting = mintingClientId === client.client_id;
                  const scopesText = (client.scopes.length ? client.scopes : [client.scope])
                    .filter(Boolean)
                    .join(", ");
                  return (
                    <TableRow
                      key={client.client_id}
                      className={
                        newAgentIds.has(client.client_id)
                          ? "bg-emerald-500/8 transition-colors"
                          : undefined
                      }
                    >
                      <TableCell>
                        <div className="font-semibold text-foreground">
                          {client.agent_name ?? client.client_name}
                        </div>
                        <div className="mt-1 flex items-center">
                          <CopyableId value={client.client_id} label="client ID" />
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge variant="secondary" className="font-mono text-[11px]">
                          {client.agent_kind ?? client.client_type}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <code className="font-mono text-xs text-muted-foreground">
                          {scopesText || "*"}
                        </code>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {client.client_type === "confidential" && (
                            <Button
                              type="button"
                              size="sm"
                              disabled={isMinting}
                              onClick={() => handleMintToken(client.client_id)}
                            >
                              {isMinting ? (
                                <>
                                  <Loader2 className="size-3.5 animate-spin" />
                                  <span>Minting…</span>
                                </>
                              ) : (
                                <span>Mint Token</span>
                              )}
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant="destructive"
                            onClick={() => setRevokeTarget(client)}
                          >
                            <Trash2 className="size-3.5" />
                            <span>Revoke</span>
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <AlertDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !revokingClientId) setRevokeTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke Bouncer OAuth client?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently revokes{" "}
              <strong className="text-foreground">
                {revokeTarget?.agent_name ?? revokeTarget?.client_name}
              </strong>{" "}
              (<code className="font-mono text-xs">{revokeTarget?.client_id}</code>) in Bouncer.
              Existing agents using this client will no longer be able to mint tokens.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revokingClientId !== null}>Cancel</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={revokingClientId !== null}
              onClick={confirmRevokeAgent}
            >
              {revokingClientId ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Revoking…</span>
                </>
              ) : (
                <span>Revoke Client</span>
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
