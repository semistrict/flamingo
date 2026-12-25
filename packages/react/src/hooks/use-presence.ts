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
  /** While it is joined. */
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

  open(): void {
    if (this.#room) return;
    this.#room = this.#join();
    const show = (state: PresenceRoomState) => {
      this.#result = { ...state, ...this.#actions };
      for (const listener of [...this.#listeners]) listener();
    };
    this.#room.subscribe(show, { immediate: true });
  }

  close(): void {
    this.#room?.close();
    this.#room = null;
  }
}

export interface PresenceResult<S extends object>
  extends PresenceRoomState<S>,
    Pick<PresenceRoom<S>, "update" | "setState" | "broadcast" | "onEvent"> {}

/** `initialState` is what the others see of you from the start. */
export type PresenceOptions<S extends object> = PresenceRoomOptions<S>;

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
