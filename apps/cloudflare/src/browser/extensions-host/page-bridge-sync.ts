import { RpcTarget, type RpcStub } from "capnweb";
import type { PageAnchorTriggerEvent, PageBridgeRpcApi } from "@flamingo/protocol";
import type { ShellBridgeCallbackApi } from "../page-bridge/types.ts";
import type { MountedExtensionState } from "./types.ts";

export function replayStateToPageBridge(
  getPageBridge: () => RpcStub<PageBridgeRpcApi> | null,
  state: MountedExtensionState,
): void {
  const pageBridge = getPageBridge();
  if (!pageBridge) return;
  const id = state.mount.id;
  if (state.selectionActions.length > 0) void pageBridge.setSelectionActions(id, state.selectionActions);
  if (state.visualActions.length > 0) void pageBridge.setVisualActions(id, state.visualActions);
  if (state.highlights.length > 0 || state.highlightDraft) {
    void pageBridge.setHighlights(id, state.highlights, state.highlightDraft);
  }
  if (state.markers.length > 0 || state.markerDraft) {
    void pageBridge.setMarkers(id, state.markers, state.markerDraft);
  }
  if (state.pendingScroll) {
    const target = state.pendingScroll;
    state.pendingScroll = null;
    setTimeout(() => {
      void getPageBridge()?.scrollTo(target.anchor, target.opts);
    }, 80);
  }
}

export class ShellBridgeCallbacks extends RpcTarget implements ShellBridgeCallbackApi {
  constructor(
    private readonly statesById: Map<string, MountedExtensionState>,
    private readonly ensureSidebarLoaded: (state: MountedExtensionState) => void,
  ) {
    super();
  }

  onSelectionAction(ownerId: string, event: PageAnchorTriggerEvent): void {
    const state = this.statesById.get(ownerId);
    if (!state) return;
    this.ensureSidebarLoaded(state);
    void state.onSelectionTrigger?.(event);
  }

  onVisualAction(ownerId: string, event: PageAnchorTriggerEvent): void {
    const state = this.statesById.get(ownerId);
    if (!state) return;
    this.ensureSidebarLoaded(state);
    void state.onVisualTrigger?.(event);
  }

  onHighlightClick(ownerId: string, itemId: string): void {
    const state = this.statesById.get(ownerId);
    if (!state) return;
    void state.onHighlightClick?.(itemId);
  }

  onMarkerClick(ownerId: string, markerId: string): void {
    const state = this.statesById.get(ownerId);
    if (!state) return;
    void state.onMarkerClick?.(markerId);
  }

  onMarkerHover(ownerId: string, markerId: string | null): void {
    const state = this.statesById.get(ownerId);
    if (!state) return;
    void state.onMarkerHover?.(markerId);
  }

  onDetachedChange(ownerId: string, detachedIds: string[]): void {
    const state = this.statesById.get(ownerId);
    if (!state) return;
    void state.onHighlightDetached?.(detachedIds);
    void state.onMarkerDetached?.(detachedIds);
  }
}
