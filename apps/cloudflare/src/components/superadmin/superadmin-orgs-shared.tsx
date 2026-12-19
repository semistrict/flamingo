export interface SuperadminOrgItem {
  id: string;
  flamingoOrgId: string;
  name: string;
  slug: string;
  domains: string[];
  auto_join_domains: boolean;
  auto_domain_org: boolean;
}

export interface SuperadminMemberItem {
  id: string;
  user_sub: string | null;
  flamingoUserId: string | null;
  displayName: string | null;
  status: string;
  role: string;
  roles: string[];
  created_at: number;
}

export function formatApiError(data: unknown, status: number): string {
  if (data && typeof data === "object" && "error" in data) {
    const err = (data as { error?: { message?: string; hint?: string } }).error;
    if (err?.message) {
      return err.hint ? `${err.message} (${err.hint})` : err.message;
    }
  }
  return `Request failed (HTTP ${status})`;
}

export function parseDomainsCsv(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((d) => d.trim().toLowerCase().replace(/^@+/, ""))
    .filter(Boolean);
}

/** Build a Bouncer-native `/auth/impersonate` link (`@bouncer/client`'s `impersonationPath` shape). */
export function bouncerImpersonateHref(options: {
  sub?: string;
  organizationId?: string;
  returnTo?: string;
}): string {
  const params = new URLSearchParams();
  if (options.sub) params.set("sub", options.sub);
  if (options.organizationId) params.set("organization_id", options.organizationId);
  if (options.returnTo) params.set("return_to", options.returnTo);
  const query = params.toString();
  return `/auth/impersonate${query ? `?${query}` : ""}`;
}
