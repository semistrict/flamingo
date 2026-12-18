import { RpcTarget, type RpcStub } from "capnweb";
import {
  extensionIdFromPath,
  FlamingoError,
  type ExtensionCacheApi,
  type ExtensionDatabaseRpcApi,
  type ExtensionHostApi,
  type ExtensionInfo,
  type ExtensionPageApi,
  type ExtensionPopoverHostApi,
  type ExtensionUiApi,
  type LiveQueryServerFrame,
  type LiveQuerySubscribeFrame,
  type PresenceViewer,
  type SiteSubscription,
} from "@flamingo/protocol";
import {
  guard,
  requirePermission,
  Subscription,
  type ExtensionsHostRuntime,
  type MountedExtensionState,
  type PopoverSlot,
} from "./types.ts";
import {
  ExtensionCacheFacet,
  ExtensionPageFacet,
  ExtensionUiFacet,
} from "./ui-page-facets.ts";

export class ExtensionHostTarget extends RpcTarget implements ExtensionHostApi {
  readonly #subscriptions = new Set<() => void>();
  readonly #ui: ExtensionUiFacet;
  readonly #page: ExtensionPageFacet;
  readonly #cache: ExtensionCacheFacet;

  constructor(
    private readonly state: MountedExtensionState,
    private readonly runtime: ExtensionsHostRuntime,
  ) {
    super();
    this.#ui = new ExtensionUiFacet(state, runtime);
    this.#page = new ExtensionPageFacet(state, runtime);
    this.#cache = new ExtensionCacheFacet(runtime, state.mount.id);
  }

  async info(): Promise<ExtensionInfo> {
    const { config } = this.runtime;
    return {
      extensionId: this.state.mount.id,
      namespace: this.state.mount.namespace,
      orgId: config.orgId,
      databaseId: config.databaseId,
      databaseName: config.databaseName,
      siteBase: config.siteBase,
      permissions: [...this.state.permissions],
      viewer: this.state.permissions.has("viewer:identity")
        ? {
            ...config.viewer,
            handle: config.viewerHandle ?? null,
            isOwner: Boolean(config.viewerIsOwner),
          }
        : null,
    };
  }

  database(): ExtensionDatabaseRpcApi {
    const { config } = this.runtime;
    // Forwarded to the server's attenuated `extension()` capability (enforces ext:<id> isolation & stamps token.flamingo.extension).
    return this.runtime.serverRoot().extension({
      orgId: config.orgId,
      databaseId: config.databaseId,
      extensionId: this.state.mount.id,
    }) as unknown as ExtensionDatabaseRpcApi;
  }

  async subscribe(
    request: LiveQuerySubscribeFrame,
    onFrame: (frame: LiveQueryServerFrame) => void,
  ): Promise<SiteSubscription> {
    return guard(async () => {
      const extId = extensionIdFromPath(request.collection);
      if (extId === this.state.mount.id) {
        requirePermission(this.state, "db:namespace");
      } else if (extId === null) {
        requirePermission(this.state, "db:read");
      } else {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          `Extension '${this.state.mount.id}' cannot subscribe to '${request.collection}'.`,
        );
      }
      const callback = (onFrame as unknown as RpcStub<(f: LiveQueryServerFrame) => void>).dup();
      const unsubscribe = this.runtime.http.subscribe({ ...request, op: "subscribe" }, (f) => {
        callback(f).catch(() => close());
      });
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        this.#subscriptions.delete(close);
        unsubscribe();
        callback[Symbol.dispose]();
      };
      this.#subscriptions.add(close);
      return new Subscription(close);
    });
  }

  async presence(): Promise<PresenceViewer[]> {
    return guard(async () => {
      requirePermission(this.state, "presence:read");
      return this.runtime.getPresenceViewers();
    });
  }

  async onPresenceChange(cb: (viewers: PresenceViewer[]) => void): Promise<SiteSubscription> {
    return guard(async () => {
      requirePermission(this.state, "presence:read");
      const dup = (cb as unknown as RpcStub<(v: PresenceViewer[]) => void>).dup();
      this.state.presenceListeners.add(dup);
      return new Subscription(() => {
        this.state.presenceListeners.delete(dup);
        dup[Symbol.dispose]();
      });
    });
  }

  ui(): ExtensionUiApi {
    return this.#ui;
  }

  page(): ExtensionPageApi {
    return this.#page;
  }

  cache(): ExtensionCacheApi {
    return this.#cache;
  }
}

export class ExtensionPopoverHostTarget extends RpcTarget implements ExtensionPopoverHostApi {
  constructor(private readonly slot: PopoverSlot) {
    super();
  }
  state(): Promise<unknown> {
    return this.slot.statePromise;
  }
  async submit(result: unknown): Promise<void> {
    this.slot.onDone(result);
  }
  async cancel(): Promise<void> {
    this.slot.onDone(null);
  }
}
