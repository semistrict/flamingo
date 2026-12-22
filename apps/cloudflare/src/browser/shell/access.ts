import { newHttpBatchRpcSession, type RpcStub } from "capnweb";
import {
  EMBED_CREDENTIAL_HEADER,
  type EmbeddedSiteRpcApi,
  type FlamingoRpcRootApi,
  type SiteDatabaseRpcApi,
} from "@flamingo/protocol";
import { SITE_REQUEST_HEADER, type ShellConfig } from "../../sites/shell-config.ts";
import type { ServerConnection } from "./server-connection.ts";

type Root = RpcStub<FlamingoRpcRootApi>;
type SiteDatabase = RpcStub<SiteDatabaseRpcApi>;

/** How a shell reaches Flamingo as the page's viewer. */
export interface ShellAccess {
  /** What the page may do with its database (the server enforces it), over the shell's lasting connection. */
  site(): SiteDatabase | Promise<SiteDatabase>;
  /** The same for one call, over a request of its own that is sent even as the shell goes away. */
  siteOnce(): SiteDatabase;
  /** A request to one of Flamingo's own URLs. */
  fetch(url: string, init?: RequestInit): Promise<Response>;
  /** Whether the viewer can connect accounts of their own to outside APIs: it takes a Flamingo sign-in. */
  readonly canConnectAccounts: boolean;
}

function fetchWith(url: string, init: RequestInit | undefined, own: Record<string, string>): Promise<Response> {
  const headers = new Headers(init?.headers);
  for (const [name, value] of Object.entries({ [SITE_REQUEST_HEADER]: "1", ...own })) headers.set(name, value);
  return fetch(url, { ...init, headers });
}

function rootOnce(): Root {
  return newHttpBatchRpcSession<FlamingoRpcRootApi>(`${location.origin}/rpc`);
}

/** The viewer's Flamingo session, in the browser's cookies. */
export function sessionAccess(
  { orgId, databaseId }: ShellConfig,
  server: ServerConnection,
  { enforceRules }: { enforceRules: boolean },
): ShellAccess {
  const site = (root: Root) =>
    root.site({ orgId, databaseId, ...(enforceRules ? { enforceRules } : {}) }) as unknown as SiteDatabase;
  return {
    site: () => site(server.root()),
    siteOnce: () => site(rootOnce()),
    fetch: (url, init) => fetchWith(url, init, {}),
    canConnectAccounts: true,
  };
}

/** The credential an embedded page's viewer has now. It is replaced every few minutes. */
export interface EmbedCredentials {
  /** `null` while there is none. */
  current(): string | null;
  /** The same, waiting for the one being asked for. Rejects when there won't be one soon. */
  credential(): Promise<string>;
}

/** Access by the credential of an embedded page's viewer (`embed/credential.ts`); no cookies. */
export class EmbedAccess implements ShellAccess {
  readonly canConnectAccounts = false;
  readonly #page: { orgId: string; databaseId: string };
  readonly #server: ServerConnection;
  readonly #credentials: EmbedCredentials;
  /** One capability for everything on a connection, so that a new credential reaches it all. */
  #held: { root: Root; site: RpcStub<EmbeddedSiteRpcApi>; credential: string } | null = null;

  constructor({ orgId, databaseId }: ShellConfig, server: ServerConnection, credentials: EmbedCredentials) {
    this.#page = { orgId, databaseId };
    this.#server = server;
    this.#credentials = credentials;
  }

  site(): SiteDatabase | Promise<SiteDatabase> {
    // Not waited for when it needn't be: the page's own call then goes in the same round trip.
    const credential = this.#credentials.current();
    if (credential) return this.#over(this.#server.root(), credential).database() as unknown as SiteDatabase;
    return this.#credentials
      .credential()
      .then((next) => this.#over(this.#server.root(), next).database() as unknown as SiteDatabase);
  }

  siteOnce(): SiteDatabase {
    const credential = this.#credentials.current() ?? "";
    return rootOnce().embeddedSite({ ...this.#page, credential }).database() as unknown as SiteDatabase;
  }

  async fetch(url: string, init?: RequestInit): Promise<Response> {
    return fetchWith(url, init, { [EMBED_CREDENTIAL_HEADER]: await this.#credentials.credential() });
  }

  /** Copy the page's database into a new one of its viewer's. */
  async clone(input: Parameters<EmbeddedSiteRpcApi["clone"]>[0]): ReturnType<EmbeddedSiteRpcApi["clone"]> {
    const credential = await this.#credentials.credential();
    return this.#over(this.#server.root(), credential).clone(input);
  }

  /** There is a new credential: what the page holds on to goes on with it. */
  renew(): void {
    const credential = this.#credentials.current();
    if (credential && this.#held) this.#over(this.#held.root, credential);
  }

  #over(root: Root, credential: string): RpcStub<EmbeddedSiteRpcApi> {
    if (this.#held?.root !== root) {
      const site = root.embeddedSite({ ...this.#page, credential }) as unknown as RpcStub<EmbeddedSiteRpcApi>;
      this.#held = { root, site, credential };
    } else if (this.#held.credential !== credential) {
      const held = this.#held;
      held.credential = credential;
      // Calls after this one go by the new credential, if it is any good; if not, start over.
      held.site.renew(credential).catch(() => {
        if (this.#held === held) this.#held = null;
      });
    }
    return this.#held.site;
  }
}
