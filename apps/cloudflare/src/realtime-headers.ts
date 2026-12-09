/**
 * Headers the Worker sets on a realtime WebSocket upgrade it forwards to a `DatabaseDO` (never a
 * client's: the Worker sets or strips them on every forwarded upgrade).
 */

/** The verified caller, as JSON (`AuthContext`): the Worker authenticated the upgrade. */
export const PRE_AUTH_HEADER = "X-Flamingo-PreAuth";

/**
 * `1`: the socket is a stored binding's watch (`this.env.DB.watch`), opened by the code runner, so
 * the caller's `bindingId` stands (trusted server access, no Security Rules). Without it, a
 * socket's `bindingId` is always cleared.
 */
export const BINDING_SOCKET_HEADER = "X-Flamingo-Binding-Socket";
