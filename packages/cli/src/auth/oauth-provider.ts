import { randomUUID } from "node:crypto";
import type {
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { FlamingoError } from "@flamingo/protocol";
import type { CredentialStore, ServerCredentials } from "./credential-store.ts";

/** How `flamingo login` takes the user through the authorization server. */
export interface InteractiveAuthorization {
  /** The loopback URL the authorization server redirects back to. */
  redirectUrl: string;
  /** Show the user the authorization page. */
  openAuthorizationUrl(url: URL): void | Promise<void>;
}

/** The redirect URI the stored client registration was made with. */
export function registeredRedirectUrl(client: StoredOAuthClientInformation | undefined): string | undefined {
  return client && "redirect_uris" in client ? client.redirect_uris[0] : undefined;
}

/**
 * The CLI's OAuth 2.1 client for one Flamingo server (public client, PKCE, loopback redirect),
 * keeping its registration and tokens in the credential store. Outside `flamingo login` it
 * only refreshes tokens: when the user must sign in again it fails with a hint to run login.
 */
export class CliOAuthProvider implements OAuthClientProvider {
  readonly #store: CredentialStore;
  readonly #server: string;
  readonly #interactive: InteractiveAuthorization | undefined;
  #credentials: ServerCredentials;
  #state: string | undefined;
  #codeVerifier: string | undefined;
  #discoveryState: OAuthDiscoveryState | undefined;

  private constructor(
    store: CredentialStore,
    server: string,
    credentials: ServerCredentials,
    interactive: InteractiveAuthorization | undefined,
  ) {
    this.#store = store;
    this.#server = server;
    this.#credentials = credentials;
    this.#interactive = interactive;
  }

  static async load(
    store: CredentialStore,
    server: string,
    interactive?: InteractiveAuthorization,
  ): Promise<CliOAuthProvider> {
    return new CliOAuthProvider(store, server, await store.get(server), interactive);
  }

  /** Whether tokens are stored (from an earlier `flamingo login`). */
  get signedIn(): boolean {
    return this.#credentials.tokens !== undefined;
  }

  /** The `state` sent with the last authorization request. */
  get expectedState(): string | undefined {
    return this.#state;
  }

  get redirectUrl(): string | undefined {
    return this.#interactive?.redirectUrl ?? registeredRedirectUrl(this.#credentials.client);
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Flamingo CLI",
      redirect_uris: this.redirectUrl ? [this.redirectUrl] : [],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  state(): string {
    this.#state = randomUUID();
    return this.#state;
  }

  clientInformation(): StoredOAuthClientInformation | undefined {
    return this.#credentials.client;
  }

  async saveClientInformation(client: StoredOAuthClientInformation): Promise<void> {
    await this.#save((c) => ({ ...c, client }));
  }

  tokens(): StoredOAuthTokens | undefined {
    return this.#credentials.tokens;
  }

  async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
    await this.#save((c) => ({ ...c, tokens }));
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    if (!this.#interactive) {
      const serverOrigin = URL.canParse(this.#server) ? new URL(this.#server).origin : undefined;
      const serverFlag = serverOrigin ? ` --server ${serverOrigin}` : " --server <url>";
      throw new FlamingoError("UNAUTHENTICATED", `Your sign-in to ${this.#server} has expired.`, {
        hint: `Run 'npx @semistrict/flamingo login${serverFlag}' (or 'npx @semistrict/flamingo login --temporary${serverFlag}' for an instant temporary workspace), or set FLAMINGO_TOKEN.`,
      });
    }
    await this.#interactive.openAuthorizationUrl(url);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.#codeVerifier = codeVerifier;
  }

  codeVerifier(): string {
    if (!this.#codeVerifier) throw new FlamingoError("UNAUTHENTICATED", "No authorization is in progress.");
    return this.#codeVerifier;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.#discoveryState = state;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.#discoveryState;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "all" || scope === "verifier") this.#codeVerifier = undefined;
    if (scope === "all" || scope === "discovery") this.#discoveryState = undefined;
    if (scope === "all") {
      await this.#save(() => ({}));
      return;
    }
    if (scope === "client") await this.#save(({ tokens }) => ({ tokens }));
    if (scope === "tokens") await this.#save(({ client }) => ({ client }));
  }

  async #save(change: (current: ServerCredentials) => ServerCredentials): Promise<void> {
    await this.#store.update(this.#server, (current) => {
      this.#credentials = change(current);
      return this.#credentials;
    });
  }
}
