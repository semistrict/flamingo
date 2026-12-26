import { CheckCircle2, Info, XCircle } from "lucide-react";
import { Badge } from "../ui/badge";
import type { ConnectionTestResult } from "./panel-shared";

/** How a test of a connection went. */
export function TestStatusPill({ result }: { result: ConnectionTestResult }) {
  if (result.ok && result.needsUserSignIn) {
    return (
      <div className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
        <Info className="mt-0.5 size-3.5 shrink-0" />
        <span>
          {result.message ??
            "OAuth app saved — connect an account from any granted site to test live calls."}
        </span>
      </div>
    );
  }

  if (result.ok) {
    const latency = typeof result.latencyMs === "number" ? ` · ${result.latencyMs}ms` : "";
    const account = result.account ? ` (Account ${result.account})` : "";
    const text = result.identity
      ? `Connected as ${result.identity}${account}${latency}`
      : result.message
        ? `${result.message}${latency}`
        : `Connected${latency}`;
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="success" className="gap-1.5 py-0.5">
          <CheckCircle2 className="size-3" />
          <span>{text}</span>
        </Badge>
      </div>
    );
  }

  const statusText = result.status ? ` (HTTP ${result.status})` : "";
  const latency = typeof result.latencyMs === "number" ? ` · ${result.latencyMs}ms` : "";
  return (
    <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-200">
      <XCircle className="mt-0.5 size-3.5 shrink-0" />
      <span>
        {result.error ?? "Connection test failed"}
        {statusText}
        {latency}
      </span>
    </div>
  );
}
