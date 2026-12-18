import { CopyButton } from "@/components/copy-button";
import { Alert } from "@/components/ui/alert";

export interface StatusBanner {
  kind: "default" | "success" | "destructive";
  title: string;
  detail?: string;
  copyValue?: string;
  copyLabel?: string;
}

export function buildSessionHeaders(sessionId?: string | null): Record<string, string> {
  return sessionId ? { "X-Flamingo-Session-Id": sessionId } : {};
}

export function StatusBannerAlert({ banner }: { banner: StatusBanner }) {
  return (
    <Alert variant={banner.kind}>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="font-medium">{banner.title}</div>
        {banner.detail && (
          <pre className="font-mono text-xs break-all whitespace-pre-wrap opacity-90">
            {banner.detail}
          </pre>
        )}
      </div>
      {banner.copyValue && (
        <CopyButton
          value={banner.copyValue}
          label={banner.copyLabel ?? "Copy"}
          className="shrink-0"
        />
      )}
    </Alert>
  );
}
