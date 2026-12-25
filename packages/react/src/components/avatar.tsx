import { Avatar as Base } from "@base-ui/react/avatar";
import { createContext, use, type ComponentProps } from "react";
import { classNames } from "../class-names.ts";
import { part } from "./part.tsx";

export type AvatarSize = "sm" | "default" | "lg";

const SizeContext = createContext<AvatarSize | null>(null);

export interface AvatarProps extends ComponentProps<"span"> {
  /** `default` is as high as a button. In an `AvatarGroup`, the group's own. */
  size?: AvatarSize;
}

/** A small round picture of who or what something is: an `AvatarImage`, and an `AvatarFallback` for when there is none. For people, use `User`. */
export function Avatar({ size, className, ...props }: AvatarProps) {
  const shared = use(SizeContext);
  return <Base.Root {...props} className={classNames("fl-avatar", LOOKS[size ?? shared ?? "default"], className)} />;
}

/** The picture. Until it has loaded, and if it cannot, the fallback shows. */
export function AvatarImage({ className, ...props }: ComponentProps<"img">) {
  return <Base.Image {...props} className={classNames("fl-avatar-image", className)} />;
}

/** Initials, or an icon. */
export function AvatarFallback({ className, ...props }: ComponentProps<"span">) {
  return <Base.Fallback {...props} className={classNames("fl-avatar-fallback", className)} />;
}

/** A mark at the corner of an avatar: a dot, or a small icon. */
export const AvatarBadge = part("AvatarBadge", "span", "fl-avatar-badge");

export interface AvatarGroupProps extends ComponentProps<"div"> {
  size?: AvatarSize;
}

/** Several avatars, each over the edge of the last, with an `AvatarGroupCount` for those left out. */
export function AvatarGroup({ size = "default", className, ...props }: AvatarGroupProps) {
  return (
    <SizeContext value={size}>
      <div {...props} className={classNames("fl-avatar-group", className)} />
    </SizeContext>
  );
}

/** How many more there are: `+3`. */
export function AvatarGroupCount({ className, ...props }: ComponentProps<"span">) {
  const size = use(SizeContext);
  return <span {...props} className={classNames("fl-avatar fl-avatar-count", LOOKS[size ?? "default"], className)} />;
}

const LOOKS = { sm: "fl-avatar-sm", default: null, lg: "fl-avatar-lg" } as const;
