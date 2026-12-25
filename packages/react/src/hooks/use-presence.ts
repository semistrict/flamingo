import { useState } from "react";
import type { FlamingoClient, PresenceRoom, PresenceRoomOptions, PresenceRoomState } from "@flamingo/client";
import { useOpened, type Openable } from "./use-opened.ts";
import { useSite } from "./use-site.ts";

type RoomActions = Pick<PresenceRoom, "update" | "setState" | "broadcast" | "onEvent">;
type RoomResult = PresenceRoomState & RoomActions;

const JOINING: PresenceRoomState = { status: "connecting", selfPeerId: null, self: null, others: [], peers: [], error: null };

/** One room, joined while a component shows it. */
class JoinedRoom implements Openable<RoomResult> {
  readonly name: string;
  readonly #join: () => PresenceRoom;
  readonly #listeners = new Set<() => void>();
  #room: PresenceRoom | null = null;
  readonly #actions: RoomActions = {
    update: (patch) => this.#room?.update(patch),
    setState: (state) => this.#room?.setState(state),
    broadcast: (event, payload, options) => this.#room?.broadcast(event, payload, options),
    onEvent: (event, listener) => this.#room?.onEvent(event, listener) ?? (() => {}),
  };
  #result: RoomResult = { ...JOINING, ...this.#actions };

  constructor(db: FlamingoClient, name: string, options?: PresenceRoomOptions) {
    this.name = name;
    this.#join = () => db.presence(name, options);
  }

  get = () => this.#result;

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  open(): () => void {
    const room = this.#join();
    this.#room = room;
    const show = (state: PresenceRoomState) => {
      this.#result = { ...state, ...this.#actions };
      for (const listener of [...this.#listeners]) listener();
    };
    room.subscribe(show, { immediate: true });
    return () => {
      room.close();
      if (this.#room === room) this.#room = null;
    };
  }
}

export interface PresenceResult<S extends object>
  extends Omit<PresenceRoomState, "self" | "others" | "peers">,
    Pick<PresenceRoom, "broadcast" | "onEvent"> {
  readonly self: Peer<S> | null;
  readonly others: readonly Peer<S>[];
  /** `self` and `others`. */
  readonly peers: readonly Peer<S>[];
  /** Change part of what the others see of you: `update({ typing: true })`. Fine to call on every mouse move. */
  update(patch: Partial<S>): void;
  /** Replace all of it. */
  setState(state: S): void;
}

/** One open page of a viewer, or an agent, in the room. */
type Peer<S> = Omit<PresenceRoomState["peers"][number], "state"> & { state: S };

export interface PresenceOptions<S extends object> extends Omit<PresenceRoomOptions, "initialState"> {
  /** What the others see of you from the start. */
  initialState?: S;
}

/**
 * Who else is in `room` right now, and what they share of themselves (a cursor, "typing"). Nothing of
 * it is stored. `options` count when you join: later changes to them do nothing.
 */
export function usePresence<S extends object = Record<string, unknown>>(
  room: string,
  options?: PresenceOptions<S>,
): PresenceResult<S> {
  const { db } = useSite();
  const join = () => new JoinedRoom(db, room, options as PresenceRoomOptions | undefined);
  const [held, hold] = useState(join);
  let joined = held;
  if (held.name !== room) hold((joined = join()));
  return useOpened(joined) as unknown as PresenceResult<S>;
}
