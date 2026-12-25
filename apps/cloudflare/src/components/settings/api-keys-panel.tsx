import { useState } from "react";
import { KeyRound, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { toastManager } from "@/components/ui/toast";
import { formatApiError } from "@/lib/api-error.ts";
import {
  buildSessionHeaders,
  StatusBannerAlert,
  type StatusBanner,
} from "./status-banner";
import { withCleanup } from "@/lib/pending.ts";

export interface ApiKeysPanelProps {
  sessionId?: string | null;
  trackRequest: <T>(fn: () => Promise<T>) => Promise<T>;
}

export function ApiKeysPanel({ sessionId, trackRequest }: ApiKeysPanelProps) {
  const [issuingKey, setIssuingKey] = useState(false);
  const [keyStatus, setKeyStatus] = useState<StatusBanner | null>(null);

  const sessionHeaders = buildSessionHeaders(sessionId);

  async function handleIssueApiKey() {
    if (issuingKey) return;
    setIssuingKey(true);
    setKeyStatus({
      kind: "default",
      title: "Minting user API key…",
      detail: "Generating an API key.",
    });

    await trackRequest(async () => {
      await withCleanup(async () => {
        try {
          const res = await fetch("/api/console/api-keys", {
            method: "POST",
            headers: sessionHeaders,
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            const msg = formatApiError(data, res.status);
            setKeyStatus({ kind: "destructive", title: "Failed to issue API key", detail: msg });
            toastManager.add({ title: "Failed to issue API key", description: msg, type: "error" });
            return;
          }
          const issued = data as { apiKey: string };
          setKeyStatus({
            kind: "success",
            title: "API Key minted (copy now — shown once)",
            detail: issued.apiKey,
            copyValue: issued.apiKey,
            copyLabel: "Copy Key",
          });
          toastManager.add({ title: "User API key minted", type: "success" });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Network error";
          setKeyStatus({ kind: "destructive", title: "Failed to issue API key", detail: msg });
          toastManager.add({ title: "Network error", description: msg, type: "error" });
        }
      }, () => {
        setIssuingKey(false);
      });
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="size-4 text-primary" />
          User API Keys
        </CardTitle>
        <CardDescription>
          Create an API key (<code className="font-mono text-xs">flg_…</code>) for{" "}
          <code className="font-mono text-xs">@semistrict/flamingo-client</code>. Note:{" "}
          <code className="font-mono text-xs">/mcp</code> and the CLI use OAuth 2.1 tokens instead.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Button type="button" onClick={handleIssueApiKey} disabled={issuingKey}>
          {issuingKey ? (
            <>
              <Loader2 className="size-4 animate-spin" />
              <span>Issuing…</span>
            </>
          ) : (
            <>
              <KeyRound className="size-4" />
              <span>Issue User API Key</span>
            </>
          )}
        </Button>
        {keyStatus && <StatusBannerAlert banner={keyStatus} />}
      </CardContent>
    </Card>
  );
}
