import type { RpcStub } from "capnweb";
import type {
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
}
