import { reportMisnamed } from "./misnamed.ts";
import { Panel, PanelClose, PanelContent, PanelDescription, PanelTitle, PanelTrigger, type PanelButtonProps, type PanelContentProps, type PanelProps, type Side } from "./panel.tsx";
import { part } from "./part.tsx";

export type SheetProps = PanelProps;

/** A panel along the side of the page, with room for more than a dialog: a record's details, filters, a menu. On a phone it comes from the bottom. */
export function Sheet(props: SheetProps) {
  reportMisnamed("Sheet", props, { onClose: "onOpenChange={setOpen}", title: "<SheetContent><SheetHeader><SheetTitle>…</SheetTitle></SheetHeader>…</SheetContent>", footer: "<SheetFooter> in its <SheetContent>", side: '<SheetContent side="left">' });
  return <Panel {...props} />;
}

export const SheetTrigger = (props: PanelButtonProps) => <PanelTrigger component="SheetTrigger" {...props} />;
export const SheetClose = (props: PanelButtonProps) => <PanelClose component="SheetClose" type="button" {...props} />;

export interface SheetContentProps extends PanelContentProps {
  side?: Side;
}

const look = (side: Side) => ({ component: "Sheet", panel: "fl-dialog fl-sheet", viewport: `fl-sheet-viewport fl-sheet-viewport-${side}`, away: side }) as const;
const LOOKS = { top: look("top"), right: look("right"), bottom: look("bottom"), left: look("left") };

/** What it shows. For another width than 440 pixels: `style={{ width: 600 }}`. */
export const SheetContent = ({ side = "right", ...props }: SheetContentProps) => <PanelContent {...props} look={LOOKS[side]} />;
export const SheetHeader = part("SheetHeader", "div", "fl-dialog-header");
export const SheetTitle = PanelTitle;
export const SheetDescription = PanelDescription;
export const SheetFooter = part("SheetFooter", "div", "fl-dialog-footer");
