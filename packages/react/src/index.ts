/** `flamingo/react`: hooks for a site's live data, and components in the organization's theme. */

export { mount } from "./app/mount.tsx";

export { useAction, type Action, type ActionOptions } from "./hooks/use-action.ts";
export { useEnv } from "./hooks/use-env.ts";
export { useLive, useLiveAll } from "./hooks/use-live.ts";
export type { LiveOptions, LiveRecord, LiveResult, LiveSource } from "./hooks/live-queries.ts";
export { useLoad, type LoadResult } from "./hooks/use-load.ts";
export { useMedia } from "./hooks/use-media.ts";
export { useNow } from "./hooks/use-now.ts";
export { usePresence, type PresenceOptions, type PresenceResult } from "./hooks/use-presence.ts";
export { useShortcuts, type Shortcuts } from "./hooks/use-shortcuts.ts";
export { useLocation, useSite, useViewer } from "./hooks/use-site.ts";
export { useWatch, type Watching, type WatchResult } from "./hooks/use-watch.ts";

export { Badge, type BadgeProps } from "./components/badge.tsx";
export { Button, type ButtonProps } from "./components/button.tsx";
export { Card, type CardProps } from "./components/card.tsx";
export { Checkbox, type CheckboxProps } from "./components/checkbox.tsx";
export { confirm, type ConfirmOptions } from "./components/confirm.tsx";
export { Dialog, type DialogProps } from "./components/dialog.tsx";
export { Empty, type EmptyProps } from "./components/empty.tsx";
export { Field, type FieldProps } from "./components/field.tsx";
export { Input, type InputProps } from "./components/input.tsx";
export { Kbd, type KbdProps } from "./components/kbd.tsx";
export { Menu, type MenuItem, type MenuProps } from "./components/menu.tsx";
export { Page, type PageProps } from "./components/page.tsx";
export { Popover, type PopoverProps } from "./components/popover.tsx";
export { RelativeTime, type RelativeTimeProps } from "./components/relative-time.tsx";
export { Row, type RowProps } from "./components/row.tsx";
export { Select, type SelectOption, type SelectProps } from "./components/select.tsx";
export { Sheet, type SheetProps } from "./components/sheet.tsx";
export { Skeleton, type SkeletonProps } from "./components/skeleton.tsx";
export { Stack, type StackProps } from "./components/stack.tsx";
export { Stat, type StatProps } from "./components/stat.tsx";
export { Switch, type SwitchProps } from "./components/switch.tsx";
export { Table, type TableProps } from "./components/table.tsx";
export { Tabs, type Tab, type TabsProps } from "./components/tabs.tsx";
export { Textarea, type TextareaProps } from "./components/textarea.tsx";
export { toast, type ToastOptions } from "./components/toast.tsx";
export { Tooltip, type TooltipProps } from "./components/tooltip.tsx";

export { Code, type CodeProps } from "./rich/code.tsx";
export { Diagram, type DiagramProps } from "./rich/diagram.tsx";
export { Markdown, type InlineRule, type MarkdownComponents, type MarkdownProps } from "./rich/markdown.tsx";

export { Asset, op, siteRef, toFlamingoError, ts } from "@flamingo/client";
export type { FlamingoClient, FlamingoEnv, FlamingoError, FlamingoSite, SiteLocation } from "@flamingo/client";
