import { DurableObject } from "cloudflare:workers";
import { withDurableObjects, type Env, type WorkerBindings } from "../env.ts";

/**
 * The base of Flamingo's Durable Objects: `this.env` is the Worker's {@link Env}, its Durable
 * Object namespaces taken from `ctx.exports` (see {@link withDurableObjects}). A subclass reads
 * `this.env`, never the bindings its constructor is given.
 */
export abstract class FlamingoDurableObject extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, bindings: WorkerBindings) {
    super(ctx, withDurableObjects(bindings, ctx.exports));
  }
}
