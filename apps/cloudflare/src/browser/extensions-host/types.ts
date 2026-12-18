import { RpcTarget, type RpcStub } from "capnweb";
import type { HttpTransport } from "@flamingo/client";
import {
  FlamingoError,
  toFlamingoError,
  type ExtensionPermission,
  type FlamingoRpcRootApi,
  type PageAnchor,
  type PageAnchorTriggerEvent,
  type PageBridgeRpcApi,
  type PageHighlightRangeSpec,
  type PageMarkerSpec,
  type PagePointAnchor,
  type PageSelectionActionSpec,
  type PageTextAnchor,
  type PageVisualActionSpec,
  type PresenceViewer,
  type SiteSubscription,
  type ThemeAppearance,
} from "@flamingo/protocol";
import type { ShellConfig, ShellExtensionMount } from "../../sites/shell-config.ts";

export interface PopoverSlot {
  entry: string;
  shell: HTMLDivElement;
  frame: HTMLIFrameElement;
  statePromise: Promise<unknown>;
  resolveState: (value: unknown) => void;
  onDone: (value: unknown) => void;
  active: boolean;
}

export interface MountedExtensionState {
  mount: ShellExtensionMount;
  permissions: Set<ExtensionPermission>;
  sidebarFrame: HTMLIFrameElement | null;
  sidebarLoaded: boolean;
  sidebarWidth: number;
  topbarBtn: HTMLButtonElement | null;
  badgeEl: HTMLSpanElement | null;
  sidebarListeners: Set<RpcStub<(open: boolean) => void>>;
  routeListeners: Set<RpcStub<(route: string) => void>>;
  presenceListeners: Set<RpcStub<(viewers: PresenceViewer[]) => void>>;
  // Cached Page Bridge state replayed whenever the page reloads/navigates
  selectionActions: PageSelectionActionSpec[];
  onSelectionTrigger: RpcStub<(event: PageAnchorTriggerEvent) => void> | null;
  visualActions: PageVisualActionSpec[];
  onVisualTrigger: RpcStub<(event: PageAnchorTriggerEvent) => void> | null;
  highlights: PageHighlightRangeSpec[];
  highlightDraft: PageTextAnchor | null;
  onHighlightClick: RpcStub<(itemId: string) => void> | null;
  onHighlightDetached: RpcStub<(detachedIds: string[]) => void> | null;
  markers: PageMarkerSpec[];
  markerDraft: PagePointAnchor | null;
  onMarkerClick: RpcStub<(markerId: string) => void> | null;
  onMarkerHover: RpcStub<(markerId: string | null) => void> | null;
  onMarkerDetached: RpcStub<(detachedIds: string[]) => void> | null;
  pendingScroll: { anchor: PageAnchor; opts?: { pulse?: boolean; itemId?: string } } | null;
  // Pre-warmed standby popover iframe ready for 0ms instant open
  warmPopover: PopoverSlot | null;
  // Active popover if opened by this extension
  popover: {
    slot: PopoverSlot;
    close: (value: unknown) => void;
  } | null;
}

export interface ExtensionsHostRuntime {
  readonly config: ShellConfig;
  readonly frame: HTMLIFrameElement;
  readonly http: HttpTransport;
  readonly serverRoot: () => RpcStub<FlamingoRpcRootApi>;
  readonly hostShadow: ShadowRoot;
  readonly statesById: Map<string, MountedExtensionState>;
  getCurrentRoute(): string;
  getCurrentAppearance(): ThemeAppearance;
  getPresenceViewers(): PresenceViewer[];
  getActiveSidebarExtId(): string | null;
  getPageBridge(): RpcStub<PageBridgeRpcApi> | null;
  setSidebarOpen(extId: string, open: boolean): void;
  ensureSidebarLoaded(state: MountedExtensionState): void;
}

export class Subscription extends RpcTarget implements SiteSubscription {
  constructor(private readonly onClose: () => void) {
    super();
  }
  close(): void {
    this.onClose();
  }
  [Symbol.dispose](): void {
    this.onClose();
  }
}

export async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new Error(JSON.stringify(toFlamingoError(err).toEnvelope()));
  }
}

export function requirePermission(state: MountedExtensionState, perm: ExtensionPermission): void {
  if (!state.permissions.has(perm)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Extension '${state.mount.id}' does not have '${perm}' permission.`,
    );
  }
}
