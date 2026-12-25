import type { ComponentProps } from "react";
import { AvatarGroup, AvatarGroupCount, type AvatarSize } from "../components/avatar.tsx";
import { usePresence } from "../hooks/use-presence.ts";
import { UserAvatar } from "./user.tsx";

export interface WhoIsHereProps extends Omit<ComponentProps<"div">, "children"> {
  /** What they have open together: `issues/${id}`. Without it, the site. */
  room?: string;
  /** How many to show before the rest is a number. */
  max?: number;
  size?: AvatarSize;
}

/** The others who have the same thing open now, each once however many tabs they have. Nothing shows while there are none. */
export function WhoIsHere({ room = "site", max = 4, size = "sm", ...props }: WhoIsHereProps) {
  const { others, self } = usePresence(room);
  const here = new Map(others.filter(({ uid, agent }) => agent || uid === null || uid !== self?.uid).map((peer) => [peer.agent?.id ?? peer.uid ?? peer.peerId, peer]));
  if (here.size === 0) return null;
  const shown = [...here].slice(0, here.size > max ? max - 1 : max);
  const more = here.size - shown.length;
  return (
    <AvatarGroup role="group" aria-label="Here now" size={size} {...props}>
      {shown.map(([key, peer]) => <UserAvatar key={key} of={peer} />)}
      {more > 0 ? <AvatarGroupCount aria-label={`and ${more} more`}>+{more}</AvatarGroupCount> : null}
    </AvatarGroup>
  );
}
