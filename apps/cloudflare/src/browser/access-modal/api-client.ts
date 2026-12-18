import { throwHttpError } from "@flamingo/client";
import type {
  ApiAccessContext,
  ApiApproveBody,
  ApiRequestAdminBody,
  ApiResourcesDiscoveryResponse,
  ApiResourcesPutBody,
  PageApiStatus,
} from "@flamingo/protocol";
import { SITE_REQUEST_HEADER } from "../../sites/shell-config.ts";

export interface AccessModalApiClient {
  fetchAccess(): Promise<ApiAccessContext>;
  fetchLatestStatus(): Promise<PageApiStatus | null>;
  approve(body: ApiApproveBody): Promise<unknown>;
  requestAdmin(body: ApiRequestAdminBody): Promise<unknown>;
  discoverResources(kind: string): Promise<ApiResourcesDiscoveryResponse>;
  putResources(body: ApiResourcesPutBody): Promise<unknown>;
}

async function apiFetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set(SITE_REQUEST_HEADER, "1");
  if (init?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(url, {
    ...init,
    credentials: "same-origin",
    headers,
  });
  if (!res.ok) await throwHttpError(res);
  return (await res.json()) as T;
}

export function createAccessModalApiClient(
  apiBase: string,
  apiId: string,
): AccessModalApiClient {
  const encodedApiId = encodeURIComponent(apiId);
  const apiUrl = `${apiBase}/apis/${encodedApiId}`;

  return {
    fetchAccess() {
      return apiFetchJson<ApiAccessContext>(`${apiUrl}/access`);
    },

    async fetchLatestStatus() {
      const data = await apiFetchJson<{ apis: PageApiStatus[] }>(`${apiBase}/apis`);
      return data.apis.find((a) => a.id === apiId) ?? null;
    },

    approve(body: ApiApproveBody) {
      return apiFetchJson(`${apiUrl}/approve`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    },

    requestAdmin(body: ApiRequestAdminBody) {
      return apiFetchJson(`${apiUrl}/request-admin`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    },

    discoverResources(kind: string) {
      return apiFetchJson<ApiResourcesDiscoveryResponse>(
        `${apiUrl}/resources?kind=${encodeURIComponent(kind)}`,
      );
    },

    putResources(body: ApiResourcesPutBody) {
      return apiFetchJson(`${apiUrl}/resources`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
    },
  };
}
