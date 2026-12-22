import { newWebSocketRpcSession, type RpcStub } from "capnweb";
import type { FlamingoRpcRootApi } from "@flamingo/protocol";

/** A long-lived RPC connection to Flamingo, re-opened after it breaks. */
export class ServerConnection {
  #root: RpcStub<FlamingoRpcRootApi> | null = null;

  /** The connection as it is now, opened if need be. */
  root(): RpcStub<FlamingoRpcRootApi> {
    if (!this.#root) {
      const root = newWebSocketRpcSession<FlamingoRpcRootApi>(`${location.origin.replace(/^http/, "ws")}/rpc`);
      root.onRpcBroken(() => {
        if (this.#root === root) this.#root = null;
      });
      this.#root = root;
    }
    return this.#root;
  }
}
