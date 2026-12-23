/**
 * Node shim for `cloudflare:workers` used only when bundling `apps/cloudflare` for `@flamingo/emulator`.
 * Keeps `OrgDO`, `UserDO`, `MemberDO`, and `DatabaseDO` running unmodified in pure Node.js.
 */
import { RpcTarget } from "capnweb";

export { RpcTarget };

export class DurableObject<TEnv = unknown> {
  protected readonly ctx: unknown;
  protected readonly env: TEnv;

  constructor(ctx: unknown, env: TEnv) {
    this.ctx = ctx;
    this.env = env;
  }

  fetch(_request: Request): Response | Promise<Response> {
    return new Response("Not implemented", { status: 501 });
  }

  alarm(): void | Promise<void> {}

  webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): void | Promise<void> {}

  webSocketClose(_ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): void | Promise<void> {}

  webSocketError(_ws: WebSocket, _error: unknown): void | Promise<void> {}
}

export class WorkerEntrypoint<TEnv = unknown> {
  protected readonly ctx: unknown;
  protected readonly env: TEnv;

  constructor(ctx: unknown, env: TEnv) {
    this.ctx = ctx;
    this.env = env;
  }
}

export function waitUntil(promise: Promise<unknown>): void {
  void promise.catch(() => {});
}
