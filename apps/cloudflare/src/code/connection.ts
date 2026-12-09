import { waitUntil } from "cloudflare:workers";
import { FlamingoError, type EnvInfo } from "@flamingo/protocol";
import type { CodeConnection } from "@flamingo/core";

/**
 * The `env` of a page's or client's database capability (`env()`, `binding(name)`), for as long
 * as the capability lasts: its connection's bindings are started on first use and shared by
 * every call, and stopped when the capability is released (Cap'n Web releases it when the
 * connection ends, or when its holder disposes it). Opened lazily: a capability used only for
 * data never starts anything.
 */
export class ConnectionEnv {
  readonly #open: () => Promise<CodeConnection>;
  #connection: Promise<CodeConnection> | null = null;
  #closed = false;

  constructor(open: () => Promise<CodeConnection>) {
    this.#open = open;
  }

  /** `env.CALLER` and the names of the bindings in `env`. */
  async info(): Promise<EnvInfo> {
    const connection = await this.#connect();
    return { caller: connection.caller, bindings: [...connection.bindings] };
  }

  /**
   * Binding `name`'s instance for this connection: its Workers RPC stub, duplicated, since Cap'n
   * Web disposes what it hands over once its holder lets go (the instance itself lives on).
   */
  async binding(name: unknown): Promise<unknown> {
    const connection = await this.#connect();
    return ((await connection.binding(String(name))) as { dup(): unknown }).dup();
  }

  /** Stop the connection's bindings (and log them), after the request that released it if need be. */
  close(): void {
    this.#closed = true;
    const connection = this.#connection;
    this.#connection = null;
    if (connection) waitUntil(connection.then((c) => c.close()).catch(() => undefined));
  }

  #connect(): Promise<CodeConnection> {
    if (this.#closed) {
      throw new FlamingoError("INVALID_QUERY", "This connection's env is closed: its bindings no longer work.", {
        hint: "Get env again (db.env()).",
      });
    }
    if (!this.#connection) {
      const connecting = this.#open();
      this.#connection = connecting;
      // A failed authorization is not kept: the next call asks again.
      connecting.catch(() => {
        if (this.#connection === connecting) this.#connection = null;
      });
    }
    return this.#connection;
  }
}
