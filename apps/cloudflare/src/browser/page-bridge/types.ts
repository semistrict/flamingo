import type { RpcStub } from "capnweb";
import type {
  CollabPointer,
  CollabSelection,
  CollabViewport,
  PageAnchor,
  PageHighlightRangeSpec,
  PageMarkerSpec,
  PagePointAnchor,
  PageSelectionActionSpec,
  PageTextAnchor,
  PageVisualActionSpec,
} from "@flamingo/protocol";

export interface ShellBridgeCallbackApi {
  onSelectionAction(ownerId: string, event: { actionId: string; anchor: PageAnchor; x: number; y: number }): void;
  onVisualAction(ownerId: string, event: { actionId: string; anchor: PageAnchor; x: number; y: number }): void;
  onHighlightClick(ownerId: string, itemId: string): void;
  onMarkerClick(ownerId: string, markerId: string): void;
  onMarkerHover(ownerId: string, markerId: string | null): void;
  onDetachedChange(ownerId: string, detachedIds: string[]): void;
  onCollabPointer(pointer: CollabPointer | null): void;
  onCollabViewport(viewport: CollabViewport): void;
  onCollabSelection(selection: CollabSelection | null): void;
  onCollabChat(chat: { text: string; active: boolean } | null): void;
  onCollabReaction(reaction: { emoji: string; x: number; y: number; rx: number }): void;
  onCollabFollowCancel(): void;
}

export interface ActiveVisualTarget {
  el: Element;
  ownerId: string;
  action: PageVisualActionSpec;
}

export interface ResolvedRangeEntry {
  ownerId: string;
  itemId: string;
  range: Range;
}

export interface PageBridgeDom {
  host: HTMLElement;
  shadow: ShadowRoot;
  pinsLayer: HTMLDivElement;
  collabLayer: HTMLDivElement;
  diagramOutline: HTMLDivElement;
  visualBar: HTMLDivElement;
  selBar: HTMLDivElement;
}

export interface PageBridgeState {
  readonly dom: PageBridgeDom;
  readonly selectionActionsByOwner: Map<string, PageSelectionActionSpec[]>;
  readonly visualActionsByOwner: Map<string, PageVisualActionSpec[]>;
  readonly highlightsByOwner: Map<string, { items: PageHighlightRangeSpec[]; draft: PageTextAnchor | null }>;
  readonly markersByOwner: Map<string, { markers: PageMarkerSpec[]; draft: PagePointAnchor | null }>;
  readonly resolvedRanges: Map<string, ResolvedRangeEntry>;
  readonly lastDetachedByOwner: Map<string, string>;
  hoveredDiagram: Element | null;
  activeVisualTarget: ActiveVisualTarget | null;
  hoveringVisualBar: boolean;
  hideHoverTimer: ReturnType<typeof setTimeout> | null;
  pendingRange: Range | null;
  selectionFrame: number;
  raf: number | null;
  shellCallbacks: RpcStub<ShellBridgeCallbackApi> | null;
  onDomMutated?: () => void;
}
