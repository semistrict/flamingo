/**
 * `@flamingo/extension-sdk`: Cap'n Web client SDK for sandboxed Flamingo site extensions.
 *
 * Inside an extension's sandboxed sidebar or popover iframe (`/sandbox-ext/<token>/...`):
 *  - `connectExtensionHost()` opens a Cap'n Web `MessageChannel` to the Flamingo Shell and returns
 *    an attenuated `RpcStub<ExtensionHostApi>` (`info`, `database`, `subscribe`, `presence`, `ui`, `page`).
 *  - `connectExtensionPopover()` connects a floating popover iframe to its `ExtensionPopoverHostApi`
 *    (`state`, `submit`, `cancel`).
 */

import { newMessagePortRpcSession, RpcTarget, type RpcStub } from "capnweb";
import {
  EXT_CONNECT_MESSAGE,
  EXT_POPOVER_CONNECT_MESSAGE,
  extSandboxBaseOf,
  type ExtensionHostApi,
  type ExtensionPopoverHostApi,
} from "@flamingo/protocol";

export { RpcTarget, type RpcStub };
export type {
  ExtensionActorInfo,
  ExtensionDatabaseRpcApi,
  ExtensionHostApi,
  ExtensionIconName,
  ExtensionInfo,
  ExtensionManifest,
  ExtensionPageApi,
  ExtensionPermission,
  ExtensionPopoverHostApi,
  ExtensionPopoverOpenOptions,
  ExtensionUiApi,
  ExtensionViewerInfo,
  PageAnchor,
  PageAnchorTriggerEvent,
  PageHighlightRangeSpec,
  PageMarkerSpec,
  PagePointAnchor,
  PageRootAnchor,
  PageSelectionActionSpec,
  PageTextAnchor,
  PageVisualActionSpec,
} from "@flamingo/protocol";

function requireExtSandboxContext(): { sandboxBase: string; shellOrigin: string } {
  if (typeof window === "undefined" || window.top === window) {
    throw new Error("Flamingo extension SDK must run inside a Flamingo extension sandbox iframe.");
  }
  const sandboxBase = extSandboxBaseOf(location.pathname);
  if (!sandboxBase) {
    throw new Error("Extension iframe URL does not have a valid /sandbox-ext/<token> base.");
  }
  const shellOrigin = new URL(location.href).origin;
  return { sandboxBase, shellOrigin };
}

/** Connect an extension sidebar/controller iframe to the Flamingo Shell over Cap'n Web. */
export function connectExtensionHost(): RpcStub<ExtensionHostApi> {
  const { sandboxBase, shellOrigin } = requireExtSandboxContext();
  const channel = new MessageChannel();
  const stub = newMessagePortRpcSession<ExtensionHostApi>(channel.port1);
  parent.postMessage({ type: EXT_CONNECT_MESSAGE, sandboxBase }, shellOrigin, [channel.port2]);
  return stub;
}

/** Connect a floating extension popover iframe to its Shell popover host over Cap'n Web. */
export function connectExtensionPopover(): RpcStub<ExtensionPopoverHostApi> {
  const { sandboxBase, shellOrigin } = requireExtSandboxContext();
  const channel = new MessageChannel();
  const stub = newMessagePortRpcSession<ExtensionPopoverHostApi>(channel.port1);
  parent.postMessage({ type: EXT_POPOVER_CONNECT_MESSAGE, sandboxBase }, shellOrigin, [channel.port2]);
  return stub;
}
