/** `flamingo/react`: hooks for a site's live data, and components in the organization's theme. */

export { mount } from "./app/mount.tsx";

export { useApi, type ApiOptions, type ApiResult } from "./apis/use-api.ts";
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
export { usePeople, type PeopleResult } from "./people/use-people.ts";
export { useWatch, type Watching, type WatchResult } from "./hooks/use-watch.ts";

export { Alert, AlertAction, AlertDescription, AlertTitle, type AlertProps } from "./components/alert.tsx";
export type { AsElement } from "./components/as-element.ts";
export { Avatar, AvatarBadge, AvatarFallback, AvatarGroup, AvatarGroupCount, AvatarImage, type AvatarGroupProps, type AvatarProps } from "./components/avatar.tsx";
export { Badge, type BadgeProps } from "./components/badge.tsx";
export { Button, type ButtonProps } from "./components/button.tsx";
export { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, type CardProps } from "./components/card.tsx";
export { Checkbox, type CheckboxProps } from "./components/checkbox.tsx";
export { confirm, type ConfirmOptions } from "./components/confirm.tsx";
export { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger, type DialogProps } from "./components/dialog.tsx";
export {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  type DropdownMenuItemProps,
  type DropdownMenuProps,
} from "./components/dropdown-menu.tsx";
export { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle, type EmptyMediaProps } from "./components/empty.tsx";
export {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSeparator,
  FieldSet,
  FieldTitle,
  type FieldErrorProps,
  type FieldProps,
} from "./components/field.tsx";
export { Input, type InputProps } from "./components/input.tsx";
export { Kbd, KbdGroup } from "./components/kbd.tsx";
export { Label } from "./components/label.tsx";
export { LiveStatus, type Followed, type LiveStatusProps } from "./components/live-status.tsx";
export { Page, type PageProps } from "./components/page.tsx";
export { PageAction, PageDescription, PageHeader, PageTitle } from "./components/page-header.tsx";
export type { PanelButtonProps, PanelContentProps } from "./components/panel.tsx";
export { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger, type PopoverProps } from "./components/popover.tsx";
export type { PopupProps } from "./components/popup.ts";
export { RelativeTime, type RelativeTimeProps } from "./components/relative-time.tsx";
export { Row, type RowProps } from "./components/row.tsx";
export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  type SelectItemProps,
  type SelectProps,
  type SelectTriggerProps,
} from "./components/select.tsx";
export { Separator, type SeparatorProps } from "./components/separator.tsx";
export { Sheet, SheetClose, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle, SheetTrigger, type SheetContentProps, type SheetProps } from "./components/sheet.tsx";
export {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarProvider,
  SidebarSeparator,
  SidebarTrigger,
  useSidebar,
  type SidebarMenuButtonProps,
  type SidebarProps,
  type SidebarProviderProps,
  type SidebarState,
} from "./components/sidebar.tsx";
export { Skeleton, type SkeletonProps } from "./components/skeleton.tsx";
export { Stack, type StackProps } from "./components/stack.tsx";
export { Stat, type StatProps } from "./components/stat.tsx";
export { Switch, type SwitchProps } from "./components/switch.tsx";
export { Table, TableBody, TableCaption, TableCell, TableFooter, TableHead, TableHeader, TableRow, type TableProps } from "./components/table.tsx";
export { Tabs, TabsContent, TabsList, TabsTrigger, type TabsListProps, type TabsProps } from "./components/tabs.tsx";
export { Textarea, type TextareaProps } from "./components/textarea.tsx";
export { toast, type PromiseToast, type ToastOptions } from "./components/toast.tsx";
export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger, type TooltipProps } from "./components/tooltip.tsx";

export { ConnectApi, type ConnectApiProps } from "./apis/connect-api.tsx";
export { Comment, CommentForm, type CommentFormProps, type CommentProps } from "./people/comment.tsx";
export type { Someone } from "./people/someone.ts";
export { User, UserAvatar, type UserAvatarProps, type UserProps } from "./people/user.tsx";
export { WhoIsHere, type WhoIsHereProps } from "./people/who-is-here.tsx";

export { Code, type CodeProps } from "./rich/code.tsx";
export { Diagram, type DiagramProps } from "./rich/diagram.tsx";
export { Markdown, type InlineRule, type MarkdownComponents, type MarkdownProps } from "./rich/markdown.tsx";

export { Asset, op, siteRef, toFlamingoError, ts, userRef } from "@flamingo/client";
export type { FlamingoClient, FlamingoEnv, FlamingoError, FlamingoSite, Person, SiteLocation, UserMarker } from "@flamingo/client";
