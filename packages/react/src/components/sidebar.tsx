import { useRender } from "@base-ui/react/use-render";
import { createContext, use, useState, type ComponentProps, type MouseEvent } from "react";
import { authorError } from "../author-error.ts";
import { classNames } from "../class-names.ts";
import { useMedia } from "../hooks/use-media.ts";
import { asElement, type AsElement } from "./as-element.ts";
import { Button, type ButtonProps } from "./button.tsx";
import { Icon } from "./icon.tsx";
import { part } from "./part.tsx";
import { Separator, type SeparatorProps } from "./separator.tsx";
import { Sheet, SheetContent } from "./sheet.tsx";

/** Narrower than this, the page has no room for it beside the content (`ui-kit/sidebar.css` has the same width). */
const NARROW = "(max-width: 767px)";

export interface SidebarState {
  state: "expanded" | "collapsed";
  /** Whether it shows beside the content. */
  open: boolean;
  setOpen(open: boolean): void;
  /** Whether it shows above the content, where there is no room beside it. */
  openMobile: boolean;
  setOpenMobile(open: boolean): void;
  isMobile: boolean;
  /** Show or hide it, whichever of the two it is. */
  toggleSidebar(): void;
}

const SidebarContext = createContext<SidebarState | null>(null);

/** The sidebar around you: whether it shows, and how to change that. */
export function useSidebar(): SidebarState {
  const state = use(SidebarContext);
  if (!state) throw authorError("A sidebar's parts and useSidebar() belong in a <SidebarProvider>, which goes around the <Sidebar> and the <SidebarInset>.");
  return state;
}

export interface SidebarProviderProps extends ComponentProps<"div"> {
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?(open: boolean): void;
}

/** Around the whole page: a `<Sidebar>`, and a `<SidebarInset>` with the content. */
export function SidebarProvider({ defaultOpen = true, open: given, onOpenChange, className, ...props }: SidebarProviderProps) {
  const [own, setOwn] = useState(defaultOpen);
  const [openMobile, setOpenMobile] = useState(false);
  const isMobile = useMedia(NARROW);
  const open = given ?? own;
  const setOpen = (next: boolean) => {
    setOwn(next);
    onOpenChange?.(next);
  };
  const toggleSidebar = () => (isMobile ? setOpenMobile(!openMobile) : setOpen(!open));
  const state: SidebarState = { state: open ? "expanded" : "collapsed", open, setOpen, openMobile, setOpenMobile, isMobile, toggleSidebar };
  return (
    <SidebarContext value={state}>
      <div {...props} className={classNames("fl-sidebar-layout", className)} />
    </SidebarContext>
  );
}

export interface SidebarProps extends ComponentProps<"div"> {
  side?: "left" | "right";
}

/** Where to go in the app: a `SidebarHeader`, `SidebarContent` that scrolls, and a `SidebarFooter`. Where there is no room, a `<SidebarTrigger>` opens it as a panel. */
export function Sidebar({ side = "left", className, "aria-label": label = "Sidebar", ...props }: SidebarProps) {
  const { isMobile, open, openMobile, setOpenMobile } = useSidebar();
  if (isMobile) {
    return (
      <Sheet open={openMobile} onOpenChange={setOpenMobile}>
        <SheetContent side={side} aria-label={label} showCloseButton={false} className="fl-sidebar-sheet">
          <div {...props} className={classNames("fl-sidebar", className)} />
        </SheetContent>
      </Sheet>
    );
  }
  if (!open) return null;
  return <aside {...props} aria-label={label} className={classNames("fl-sidebar", side === "right" && "fl-sidebar-right", className)} />;
}

/** The button that shows and hides the sidebar. Put it at the top of the content. */
export function SidebarTrigger({ onClick, children, ...props }: ButtonProps) {
  const { toggleSidebar, isMobile, open, openMobile } = useSidebar();
  const click = (event: MouseEvent<HTMLButtonElement>) => {
    onClick?.(event);
    toggleSidebar();
  };
  return (
    <Button type="button" variant="ghost" size="icon-sm" aria-label="Sidebar" {...props} aria-expanded={isMobile ? openMobile : open} onClick={click}>
      {children ?? <Icon name="sidebar" />}
    </Button>
  );
}

/** The content, beside the sidebar. */
export const SidebarInset = part("SidebarInset", "main", "fl-sidebar-inset");

export const SidebarHeader = part("SidebarHeader", "div", "fl-sidebar-header");
export const SidebarContent = part("SidebarContent", "div", "fl-sidebar-content");
export const SidebarFooter = part("SidebarFooter", "div", "fl-sidebar-footer");
export const SidebarGroup = part("SidebarGroup", "div", "fl-sidebar-group");
export const SidebarGroupLabel = part("SidebarGroupLabel", "h2", "fl-sidebar-group-label");
export const SidebarGroupAction = (props: ButtonProps) => <Button type="button" variant="ghost" size="icon-xs" {...props} className={classNames("fl-sidebar-group-action", props.className)} />;
export const SidebarGroupContent = part("SidebarGroupContent", "div");
export const SidebarSeparator = (props: SeparatorProps) => <Separator {...props} />;
export const SidebarMenu = part("SidebarMenu", "ul", "fl-sidebar-menu");
export const SidebarMenuItem = part("SidebarMenuItem", "li", "fl-sidebar-menu-item");
/** At the right of its item: how many there are. */
export const SidebarMenuBadge = part("SidebarMenuBadge", "span", "fl-sidebar-menu-badge");
export const SidebarMenuAction = (props: ButtonProps) => <Button type="button" variant="ghost" size="icon-xs" {...props} className={classNames("fl-sidebar-menu-action", props.className)} />;
export const SidebarMenuSub = part("SidebarMenuSub", "ul", "fl-sidebar-menu fl-sidebar-menu-sub");
export const SidebarMenuSubItem = part("SidebarMenuSubItem", "li", "fl-sidebar-menu-item");

export interface SidebarMenuButtonProps extends Omit<ComponentProps<"button">, "children">, AsElement {
  /** Whether it is where the viewer is now. */
  isActive?: boolean;
}

/** One place to go: `<SidebarMenuButton isActive render={<a href="/inbox" />}><Inbox /> Inbox</SidebarMenuButton>`. A `<Link>` of `flamingo/router` knows itself whether it is active. The panel on a phone closes behind it. */
export function SidebarMenuButton({ isActive, onClick, className, ...given }: SidebarMenuButtonProps) {
  const { setOpenMobile } = useSidebar();
  const { render, ...props } = asElement("SidebarMenuButton", given);
  const click = (event: MouseEvent<HTMLButtonElement>) => {
    onClick?.(event);
    setOpenMobile(false);
  };
  return useRender({
    render: render ?? <button type="button" />,
    props: { ...props, "aria-current": isActive ? ("page" as const) : undefined, onClick: click, className: classNames("fl-sidebar-menu-button", className) },
  });
}

export const SidebarMenuSubButton = SidebarMenuButton;
