import type { RpcStub } from "capnweb";
import { EMBED_CREDENTIAL_HEADER, type FlamingoRpcRootApi, type SiteDatabaseRpcApi } from "@flamingo/protocol";
import { SITE_REQUEST_HEADER, type ShellConfig } from "../../sites/shell-config.ts";

type Root = RpcStub<FlamingoRpcRootApi>;

/** How a shell reaches Flamingo as the page's viewer. */
export interface ShellAccess {
  /** What the page may do with its database (the server enforces it), over the connection `root`. */
  site(root: Root): RpcStub<SiteDatabaseRpcApi>;
  /** A request to one of Flamingo's own URLs. */
  fetch(url: string, init?: RequestInit): Promise<Response>;
  /**
   * Whether windows the shell opens share its storage, so the callback page can tell it when a
   * sign-in is done. Not so in another app's page, whose windows may even be another browser's.
   */
  readonly windowsReportBack: boolean;
}

function fetchWith(own: Record<string, string>): ShellAccess["fetch"] {
  return (url, init) => {
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(own)) headers.set(name, value);
    return fetch(url, { ...init, headers });
  };
}

/** The viewer's Flamingo session, in the browser's cookies. */
export function sessionAccess(
  { orgId, databaseId }: ShellConfig,
  { enforceRules }: { enforceRules: boolean },
): ShellAccess {
  return {
    site: (root) => root.site({ orgId, databaseId, ...(enforceRules ? { enforceRules } : {}) }) as never,
    fetch: fetchWith({ [SITE_REQUEST_HEADER]: "1" }),
    windowsReportBack: true,
  };
}

/** The grant an embedded page's viewer gave the app around it (`embed/credential.ts`); no cookies. */
export function embedAccess({ orgId, databaseId }: ShellConfig, credential: string): ShellAccess {
  return {
    site: (root) => root.embeddedSite({ orgId, databaseId, credential }).database() as never,
    fetch: fetchWith({ [SITE_REQUEST_HEADER]: "1", [EMBED_CREDENTIAL_HEADER]: credential }),
    windowsReportBack: false,
  };
}
