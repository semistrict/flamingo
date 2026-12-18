import { RpcTarget, type RpcStub } from "capnweb";
import {
  FlamingoError,
  type ExtensionCacheApi,
  type ExtensionPageApi,
  type ExtensionPopoverOpenOptions,
  type ExtensionUiApi,
  type PageAnchor,
  type PageAnchorTriggerEvent,
  type PageHighlightRangeSpec,
  type PageMarkerSpec,
  type PagePointAnchor,
  type PageSelectionActionSpec,
  type PageTextAnchor,
  type PageVisualActionSpec,
  type SiteSubscription,
} from "@flamingo/protocol";
import { createScopedShellCache, type ScopedShellCache } from "../cache.ts";
import {
  createPopoverSlot,
  focusPopoverFrame,
  pushAppearanceToIframe,
  warmPopoverFor,
} from "./chrome-ui.ts";
import {
  guard,
  requirePermission,
  Subscription,
  type ExtensionsHostRuntime,
  type MountedExtensionState,
  type PopoverSlot,
} from "./types.ts";

export class ExtensionUiFacet extends RpcTarget implements ExtensionUiApi {
  constructor(
    private readonly state: MountedExtensionState,
    private readonly runtime: ExtensionsHostRuntime,
  ) {
    super();
  }

  async setBadge(count: number): Promise<void> {
    const badge = this.state.badgeEl;
    if (!badge) return;
    const n = Math.max(0, Math.floor(count));
    badge.textContent = String(n);
    badge.className = `badge${n === 0 ? " zero" : ""}`;
  }

  async openSidebar(): Promise<void> {
    this.runtime.setSidebarOpen(this.state.mount.id, true);
  }

  async closeSidebar(): Promise<void> {
    this.runtime.setSidebarOpen(this.state.mount.id, false);
  }

  async toggleSidebar(): Promise<void> {
    this.runtime.setSidebarOpen(
      this.state.mount.id,
      this.runtime.getActiveSidebarExtId() !== this.state.mount.id,
    );
  }

  async isSidebarOpen(): Promise<boolean> {
    return this.runtime.getActiveSidebarExtId() === this.state.mount.id;
  }

  async onSidebarToggle(cb: (open: boolean) => void): Promise<SiteSubscription> {
    const dup = (cb as unknown as RpcStub<(open: boolean) => void>).dup();
    this.state.sidebarListeners.add(dup);
    return new Subscription(() => {
      this.state.sidebarListeners.delete(dup);
      dup[Symbol.dispose]();
    });
  }

  openPopover<TResult = unknown>(popOpts: ExtensionPopoverOpenOptions): Promise<TResult | null> {
    return guard(async () => {
      const popSurface = this.state.mount.manifest.surfaces.popover;
      const entry = popOpts.entry || popSurface?.entry;
      if (!entry) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Extension '${this.state.mount.id}' does not declare a popover surface.`,
        );
      }
      // Close any previous popover for this extension
      this.state.popover?.close(null);

      const width = popOpts.width ?? popSurface?.width ?? 324;
      const height = popOpts.height ?? popSurface?.height ?? 192;
      const frameRect = this.runtime.frame.getBoundingClientRect();
      const absX = frameRect.left + popOpts.x;
      const absY = frameRect.top + popOpts.y;
      const activeSidebarExtId = this.runtime.getActiveSidebarExtId();
      const activeWidth =
        activeSidebarExtId && window.innerWidth >= 820
          ? this.runtime.statesById.get(activeSidebarExtId)?.sidebarWidth ?? 0
          : 0;
      const maxRight = window.innerWidth - activeWidth;
      const left = Math.max(12, Math.min(maxRight - width - 12, absX));
      const top = Math.max(52, Math.min(window.innerHeight - height - 16, absY));

      // Reuse the pre-warmed standby iframe when available for 0ms instant open!
      let slot: PopoverSlot;
      if (this.state.warmPopover && this.state.warmPopover.entry === entry) {
        slot = this.state.warmPopover;
        this.state.warmPopover = null;
        slot.active = true;
      } else {
        slot = createPopoverSlot(
          this.state,
          entry,
          false,
          this.runtime.hostShadow,
          () => this.runtime.getCurrentAppearance(),
        );
      }

      const backdrop = document.createElement("div");
      backdrop.className = "popover-backdrop";
      this.runtime.hostShadow.insertBefore(backdrop, slot.shell);

      slot.shell.style.left = `${left}px`;
      slot.shell.style.top = `${top}px`;
      slot.shell.style.width = `${width}px`;
      slot.shell.style.height = `${height}px`;
      slot.shell.classList.remove("warm");
      // Force style flush so the CSS opacity/transform fade-in transition always runs cleanly
      void slot.shell.offsetWidth;
      slot.shell.classList.add("open");

      pushAppearanceToIframe(
        slot.frame,
        this.state.mount.sandboxBase,
        this.runtime.getCurrentAppearance(),
      );
      slot.resolveState(popOpts.state ?? null);

      // Shift focus out of the page iframe straight into the popover input
      focusPopoverFrame(slot.frame, this.state.mount.sandboxBase);
      requestAnimationFrame(() => {
        if (slot.active) focusPopoverFrame(slot.frame, this.state.mount.sandboxBase);
      });
      setTimeout(() => {
        if (slot.active) focusPopoverFrame(slot.frame, this.state.mount.sandboxBase);
      }, 45);

      return await new Promise<TResult | null>((resolve) => {
        let closed = false;
        const onKeyDown = (ev: KeyboardEvent) => {
          if (ev.key === "Escape") close(null);
        };
        const close = (value: unknown) => {
          if (closed) return;
          closed = true;
          slot.active = false;
          window.removeEventListener("keydown", onKeyDown);
          backdrop.remove();
          slot.shell.classList.remove("open");
          slot.shell.remove();
          if (this.state.popover?.slot === slot) this.state.popover = null;
          resolve(value as TResult | null);
          // Quietly pre-warm the next standby popover in the background
          setTimeout(
            () =>
              warmPopoverFor(
                this.state,
                this.runtime.hostShadow,
                () => this.runtime.getCurrentAppearance(),
              ),
            120,
          );
        };
        slot.onDone = (v) => close(v);
        backdrop.addEventListener("click", () => close(null));
        window.addEventListener("keydown", onKeyDown);
        this.state.popover = { slot, close };
      });
    });
  }

  async closePopover(): Promise<void> {
    this.state.popover?.close(null);
  }
}

export class ExtensionPageFacet extends RpcTarget implements ExtensionPageApi {
  constructor(
    private readonly state: MountedExtensionState,
    private readonly runtime: ExtensionsHostRuntime,
  ) {
    super();
  }

  async route(): Promise<string> {
    return this.runtime.getCurrentRoute();
  }

  async navigate(route: string): Promise<void> {
    requirePermission(this.state, "page:scroll");
    const normalized = route.startsWith("/") ? route : `/${route}`;
    this.runtime.frame.src = `${this.runtime.config.sandboxBase}${normalized}`;
  }

  async onRouteChange(cb: (route: string) => void): Promise<SiteSubscription> {
    const dup = (cb as unknown as RpcStub<(route: string) => void>).dup();
    this.state.routeListeners.add(dup);
    return new Subscription(() => {
      this.state.routeListeners.delete(dup);
      dup[Symbol.dispose]();
    });
  }

  async setSelectionActions(
    actions: PageSelectionActionSpec[],
    onTrigger: (event: PageAnchorTriggerEvent) => void,
  ): Promise<void> {
    return guard(async () => {
      requirePermission(this.state, "page:selection");
      this.state.onSelectionTrigger?.[Symbol.dispose]();
      this.state.onSelectionTrigger = (onTrigger as unknown as RpcStub<(e: PageAnchorTriggerEvent) => void>).dup();
      this.state.selectionActions = actions;
      await this.runtime.getPageBridge()?.setSelectionActions(this.state.mount.id, actions);
    });
  }

  async setVisualActions(
    actions: PageVisualActionSpec[],
    onTrigger: (event: PageAnchorTriggerEvent) => void,
  ): Promise<void> {
    return guard(async () => {
      requirePermission(this.state, "page:visual-pin");
      this.state.onVisualTrigger?.[Symbol.dispose]();
      this.state.onVisualTrigger = (onTrigger as unknown as RpcStub<(e: PageAnchorTriggerEvent) => void>).dup();
      this.state.visualActions = actions;
      await this.runtime.getPageBridge()?.setVisualActions(this.state.mount.id, actions);
    });
  }

  async setHighlights(
    items: PageHighlightRangeSpec[],
    hlOpts?: {
      draft?: PageTextAnchor | null;
      onClick?: (itemId: string) => void;
      onDetached?: (detachedIds: string[]) => void;
    },
  ): Promise<void> {
    return guard(async () => {
      requirePermission(this.state, "page:highlights");
      if (hlOpts?.onClick) {
        this.state.onHighlightClick?.[Symbol.dispose]();
        this.state.onHighlightClick = (hlOpts.onClick as unknown as RpcStub<(id: string) => void>).dup();
      }
      if (hlOpts?.onDetached) {
        this.state.onHighlightDetached?.[Symbol.dispose]();
        this.state.onHighlightDetached = (hlOpts.onDetached as unknown as RpcStub<(ids: string[]) => void>).dup();
      }
      this.state.highlights = items;
      this.state.highlightDraft = hlOpts?.draft ?? null;
      await this.runtime.getPageBridge()?.setHighlights(this.state.mount.id, items, this.state.highlightDraft);
    });
  }

  async setMarkers(
    markers: PageMarkerSpec[],
    mOpts?: {
      draft?: PagePointAnchor | null;
      onClick?: (markerId: string) => void;
      onHover?: (markerId: string | null) => void;
      onDetached?: (detachedIds: string[]) => void;
    },
  ): Promise<void> {
    return guard(async () => {
      requirePermission(this.state, "page:markers");
      if (mOpts?.onClick) {
        this.state.onMarkerClick?.[Symbol.dispose]();
        this.state.onMarkerClick = (mOpts.onClick as unknown as RpcStub<(id: string) => void>).dup();
      }
      if (mOpts?.onHover) {
        this.state.onMarkerHover?.[Symbol.dispose]();
        this.state.onMarkerHover = (mOpts.onHover as unknown as RpcStub<(id: string | null) => void>).dup();
      }
      if (mOpts?.onDetached) {
        this.state.onMarkerDetached?.[Symbol.dispose]();
        this.state.onMarkerDetached = (mOpts.onDetached as unknown as RpcStub<(ids: string[]) => void>).dup();
      }
      this.state.markers = markers;
      this.state.markerDraft = mOpts?.draft ?? null;
      await this.runtime.getPageBridge()?.setMarkers(this.state.mount.id, markers, this.state.markerDraft);
    });
  }

  async scrollTo(anchor: PageAnchor, scrollOpts?: { pulse?: boolean; itemId?: string }): Promise<void> {
    return guard(async () => {
      requirePermission(this.state, "page:scroll");
      const pageBridge = this.runtime.getPageBridge();
      if (pageBridge) {
        await pageBridge.scrollTo(anchor, scrollOpts);
      } else {
        this.state.pendingScroll = { anchor, opts: scrollOpts };
      }
    });
  }
}

export class ExtensionCacheFacet extends RpcTarget implements ExtensionCacheApi {
  readonly #store: ScopedShellCache;
  constructor(runtime: ExtensionsHostRuntime, extensionId: string) {
    super();
    this.#store = createScopedShellCache(
      runtime.config.orgId,
      runtime.config.databaseId,
      runtime.config.viewer.uid,
      `ext:${extensionId}`,
    );
  }
  get(key: string): Promise<string | null> {
    return this.#store.get(key);
  }
  set(key: string, value: string): Promise<void> {
    return this.#store.set(key, value);
  }
  delete(key: string): Promise<void> {
    return this.#store.delete(key);
  }
  clear(): Promise<void> {
    return this.#store.clear();
  }
}
