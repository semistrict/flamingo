import type { ComponentProps, ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { Avatar, AvatarBadge, AvatarFallback, type AvatarSize } from "../components/avatar.tsx";
import { Icon } from "../components/icon.tsx";
import { useViewer } from "../hooks/use-site.ts";
import { hueOf, initialsOf, knownOf, type Known, type Someone } from "./someone.ts";
import { useNameOf } from "./use-people.ts";

interface OfSomeone {
  /**
   * Who: a record's `{ $user }`, `useViewer()`, someone out of `usePeople()` or `usePresence()`, an
   * `{ $actor }` stamp, a user ID such as `record.ownerId`, or only a name.
   */
  of: Someone | null | undefined;
}

export interface UserProps extends OfSomeone, Omit<ComponentProps<"span">, "children"> {
  /** What to show for nobody: "Unassigned". Without it, nothing shows. */
  none?: ReactNode;
  size?: AvatarSize;
}

/** Someone, by avatar and name: `<User of={task.data.assignee} none="Unassigned" />`. */
export function User({ of, none, size = "sm", className, ...props }: UserProps) {
  const who = useWho(of);
  if (!who) return none == null ? null : <span {...props} className={classNames("fl-user fl-user-none", className)}>{none}</span>;
  return (
    <span {...props} className={classNames("fl-user", className)}>
      <Portrait who={who} size={size} aria-hidden="true" />
      <span className="fl-user-name" title={who.title}>
        {who.name}
      </span>
    </span>
  );
}

export interface UserAvatarProps extends OfSomeone, Omit<ComponentProps<"span">, "children"> {
  size?: AvatarSize;
}

/** Someone, by avatar alone, with the name on hover and for screen readers. For nobody, an empty circle. */
export function UserAvatar({ of, size, className, ...props }: UserAvatarProps) {
  const who = useWho(of);
  if (!who) return <Avatar {...props} size={size} aria-hidden="true" className={classNames("fl-avatar-none", className)} />;
  return <Portrait who={who} size={size} role="img" aria-label={who.title} title={who.title} className={className} {...props} />;
}

interface Who {
  key: string;
  name: string;
  /** With whom an agent acts for. */
  title: string;
  isAgent: boolean;
}

function useWho(someone: Someone | null | undefined): Who | null {
  const known = knownOf(someone, useViewer());
  const found = useNameOf(known?.name === null ? known.id : null);
  return known && whoIs(known, found ?? "Someone");
}

function whoIs({ id, name: given, agent }: Known, otherwise: string): Who {
  const person = given ?? otherwise;
  if (!agent || agent === person) return { key: id ?? person, name: person, title: person, isAgent: Boolean(agent) };
  return { key: agent, name: agent, title: `${agent}, for ${person}`, isAgent: true };
}

function Portrait({ who, className, ...props }: { who: Who; size?: AvatarSize } & ComponentProps<"span">) {
  return (
    <Avatar {...props} className={classNames(`fl-avatar-${hueOf(who.key)}`, className)}>
      <AvatarFallback>{initialsOf(who.name)}</AvatarFallback>
      {who.isAgent ? (
        <AvatarBadge>
          <Icon name="agent" size={9} />
        </AvatarBadge>
      ) : null}
    </Avatar>
  );
}
