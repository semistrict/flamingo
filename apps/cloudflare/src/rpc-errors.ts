import { toFlamingoError } from "@flamingo/protocol";

/**
 * Run `fn` for an RPC caller: a failure leaves as its canonical error envelope serialized into
 * `Error.message`, the one part of an error both Cap'n Web and Workers RPC carry intact
 * (`toFlamingoError` turns it back into the same `FlamingoError` on the other side).
 */
export async function rpcGuard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new Error(JSON.stringify(toFlamingoError(err).toEnvelope()));
  }
}
