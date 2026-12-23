import { RpcTarget } from "capnweb";
import type {
  SiteAnchor,
  SiteBridgeRpcApi,
  SiteHighlightRangeSpec,
  SiteMarkerSpec,
  SitePointAnchor,
  SiteSelectionActionSpec,
  SiteTextAnchor,
  SiteVisualActionSpec,
  ViewAction,
} from "@flamingo/protocol";
import { pageView } from "../view-page.ts";
import { collectTextNodes, resolveTextRange } from "./anchors.ts";
import { scrollToAnchor } from "./interactions.ts";
import { renderVisualControl, scheduleRender, setActiveVisualTarget } from "./overlays.ts";
import type { PageBridgeState } from "./types.ts";

export class PageBridgeTarget extends RpcTarget implements SiteBridgeRpcApi {
  readonly #view: ReturnType<typeof pageView>;

  constructor(
    private readonly state: PageBridgeState,
    private readonly sandboxBase: string,
  ) {
    super();
    this.#view = pageView(state.dom.shadow, (exact) => {
      const nodes = collectTextNodes();
      return resolveTextRange(
        { type: "text", exact, prefix: "", suffix: "", selector: "" },
        nodes,
        nodes.map(({ node }) => node.nodeValue).join(""),
      );
    });
  }

  async view(request: ViewAction) {
    return this.#view.perform(
      request,
      location.pathname.slice(this.sandboxBase.length, this.sandboxBase.length + 512) || "/",
    );
  }

  async followEdits(enabled: boolean) {
    this.#view.follow(enabled);
  }

  async clearView() {
    this.#view.clear();
  }

  async setSelectionActions(ownerId: string, actions: SiteSelectionActionSpec[]): Promise<void> {
    if (actions.length === 0) this.state.selectionActionsByOwner.delete(ownerId);
    else this.state.selectionActionsByOwner.set(ownerId, actions);
  }

  async setVisualActions(ownerId: string, actions: SiteVisualActionSpec[]): Promise<void> {
    if (actions.length === 0) this.state.visualActionsByOwner.delete(ownerId);
    else this.state.visualActionsByOwner.set(ownerId, actions);
    renderVisualControl(this.state);
  }

  async setHighlights(
    ownerId: string,
    items: SiteHighlightRangeSpec[],
    draft: SiteTextAnchor | null = null,
  ): Promise<void> {
    if (items.length === 0 && !draft) this.state.highlightsByOwner.delete(ownerId);
    else this.state.highlightsByOwner.set(ownerId, { items, draft });
    scheduleRender(this.state);
  }

  async setMarkers(
    ownerId: string,
    markers: SiteMarkerSpec[],
    draft: SitePointAnchor | null = null,
  ): Promise<void> {
    if (markers.length === 0 && !draft) this.state.markersByOwner.delete(ownerId);
    else this.state.markersByOwner.set(ownerId, { markers, draft });
    scheduleRender(this.state);
  }

  async scrollTo(anchor: SiteAnchor, opts?: { pulse?: boolean; itemId?: string }): Promise<void> {
    scrollToAnchor(this.state, anchor, opts);
  }

  async clearOwner(ownerId: string): Promise<void> {
    this.state.selectionActionsByOwner.delete(ownerId);
    this.state.visualActionsByOwner.delete(ownerId);
    this.state.highlightsByOwner.delete(ownerId);
    this.state.markersByOwner.delete(ownerId);
    this.state.lastDetachedByOwner.delete(ownerId);
    if (this.state.activeVisualTarget?.ownerId === ownerId) setActiveVisualTarget(this.state, null);
    scheduleRender(this.state);
  }
}
