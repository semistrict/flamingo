import type { FlamingoError, SiteApiStatus } from "@flamingo/client";
import { useAction, type Action } from "../hooks/use-action.ts";
import { useLoad } from "../hooks/use-load.ts";
import { useSite } from "../hooks/use-site.ts";

export interface ApiOptions {
  /** Why the page needs it. Whoever approves the access reads it. */
  reason?: string;
}

export interface ApiResult {
  id: string;
  /** What it is called in its manifest, or its ID. */
  name: string;
  /** Whether the viewer can call it now. */
  ready: boolean;
  /** Someone who manages the site has to set it up, or allow its use, before the viewer can sign in to it. */
  needsApproval: boolean;
  /** True until it is known whether it is ready, and while that is checked again. */
  loading: boolean;
  /** Why that is not known. */
  error: FlamingoError | null;
  /** All that Flamingo says of it. */
  status: SiteApiStatus | null;
  /** Call it. Flamingo adds the credential on the server. */
  fetch(input: string | URL, init?: RequestInit): Promise<Response>;
  /** Ask for access, or sign in, in a window of Flamingo's. Call it from a click. */
  connect: Action<[]>;
  /** Forget the viewer's own sign-in. */
  disconnect: Action<[]>;
  /** Check again, such as after someone approved it. */
  reload(): void;
}

/** One of the site's outside APIs, `apis/<id>.jsonc`, and whether the viewer can use it. Until then, show a `<ConnectApi>`. */
export function useApi(id: string, { reason }: ApiOptions = {}): ApiResult {
  const { site } = useSite();
  const api = site.apis.open(id);
  const { data: status, error, loading, reload } = useLoad(id, () => api.status());
  const connect = useAction(async () => {
    await api.requestAccess(reason ? { reason } : undefined);
    reload();
  });
  const disconnect = useAction(async () => {
    await api.disconnect();
    reload();
  });
  const fetch: ApiResult["fetch"] = (input, init) => api.fetch(input, init);
  const grant = status?.grantState;
  const ready = !error && grant === "ready";
  return {
    id,
    name: status?.name ?? id,
    ready,
    // One that is not among the site's, or not among those the viewer may use, is for someone else to add.
    needsApproval: status !== undefined && !ready && grant !== "needs_connect",
    loading,
    error,
    status: status ?? null,
    fetch,
    connect,
    disconnect,
    reload,
  };
}
