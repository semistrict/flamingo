import { newMessagePortRpcSession, RpcTarget, type RpcStub } from "capnweb";
import type {
  CollabPointer,
  CollabSelection,
  CollabViewport,
  PageAnchor,
  PageAnchorTriggerEvent,
  PageBridgeRpcApi,
} from "@flamingo/protocol";
import type { ShellBridgeCallbackApi } from "../page-bridge/types.ts";

export interface PageBridgeCommentsConsumer {
  onSelectionAction(ownerId: string, event: PageAnchorTriggerEvent): void;
  onVisualAction(ownerId: string, event: PageAnchorTriggerEvent): void;
  onHighlightClick(ownerId: string, itemId: string): void;
  onMarkerClick(ownerId: string, markerId: string): void;
  onMarkerHover(ownerId: string, markerId: string | null): void;
  onDetachedChange(ownerId: string, detachedIds: string[]): void;
}

export interface PageBridgeCollabConsumer {
  onCollabPointer(pointer: CollabPointer | null): void;
  onCollabViewport(viewport: CollabViewport): void;
  onCollabSelection(selection: CollabSelection | null): void;
  onCollabChat(chat: { text: string; active: boolean } | null): void;
  onCollabReaction(reaction: { emoji: string; x: number; y: number; rx: number }): void;
  onCollabFollowCancel(): void;
}

class CompositeShellBridgeCallbacks extends RpcTarget implements ShellBridgeCallbackApi {
  constructor(
    private readonly comments: PageBridgeCommentsConsumer | null,
    private readonly collab: PageBridgeCollabConsumer | null,
  ) {
    super();
  }

  onSelectionAction(ownerId: string, event: { actionId: string; anchor: PageAnchor; x: number; y: number }): void {
    this.comments?.onSelectionAction(ownerId, event);
  }

  onVisualAction(ownerId: string, event: { actionId: string; anchor: PageAnchor; x: number; y: number }): void {
    this.comments?.onVisualAction(ownerId, event);
  }

  onHighlightClick(ownerId: string, itemId: string): void {
    this.comments?.onHighlightClick(ownerId, itemId);
  }

  onMarkerClick(ownerId: string, markerId: string): void {
    this.comments?.onMarkerClick(ownerId, markerId);
  }

  onMarkerHover(ownerId: string, markerId: string | null): void {
    this.comments?.onMarkerHover(ownerId, markerId);
  }

  onDetachedChange(ownerId: string, detachedIds: string[]): void {
    this.comments?.onDetachedChange(ownerId, detachedIds);
  }

  onCollabPointer(pointer: CollabPointer | null): void {
    this.collab?.onCollabPointer(pointer);
  }

  onCollabViewport(viewport: CollabViewport): void {
    this.collab?.onCollabViewport(viewport);
  }

  onCollabSelection(selection: CollabSelection | null): void {
    this.collab?.onCollabSelection(selection);
  }

  onCollabChat(chat: { text: string; active: boolean } | null): void {
    this.collab?.onCollabChat(chat);
  }

  onCollabReaction(reaction: { emoji: string; x: number; y: number; rx: number }): void {
    this.collab?.onCollabReaction(reaction);
  }

  onCollabFollowCancel(): void {
    this.collab?.onCollabFollowCancel();
  }
}

/**
 * Connect the single Cap'n Web Page Bridge MessagePort in the Shell and fan out callbacks
 * cleanly between built-in Shell Comments and built-in Live Collaboration.
 */
export function connectShellPageBridge(
  port: MessagePort,
  consumers: {
    comments: PageBridgeCommentsConsumer | null;
    collab: PageBridgeCollabConsumer | null;
  },
): RpcStub<PageBridgeRpcApi> {
  return newMessagePortRpcSession<PageBridgeRpcApi>(
    port,
    new CompositeShellBridgeCallbacks(consumers.comments, consumers.collab),
  );
}
