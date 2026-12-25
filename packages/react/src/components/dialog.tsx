import { reportMisnamed } from "./misnamed.ts";
import { Panel, PanelClose, PanelContent, PanelDescription, PanelTitle, PanelTrigger, type PanelButtonProps, type PanelContentProps, type PanelProps } from "./panel.tsx";
import { part } from "./part.tsx";

export type DialogProps = PanelProps;

/**
 * Something to finish or close before going on. The focus goes to its first control, and back when it closes.
 * Open it with a `<DialogTrigger>` in it, or with `open` and `onOpenChange`.
 */
export function Dialog(props: DialogProps) {
  reportMisnamed("Dialog", props, { onClose: "onOpenChange={setOpen}", title: "<DialogContent><DialogHeader><DialogTitle>…</DialogTitle></DialogHeader>…</DialogContent>", footer: "<DialogFooter> in its <DialogContent>" });
  return <Panel {...props} />;
}

/** What opens it: `<DialogTrigger render={<Button />}>New task</DialogTrigger>`. */
export const DialogTrigger = (props: PanelButtonProps) => <PanelTrigger component="DialogTrigger" {...props} />;
/** What closes it, as Escape does: `<DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>`. */
export const DialogClose = (props: PanelButtonProps) => <PanelClose component="DialogClose" type="button" {...props} />;

const LOOK = { component: "Dialog", panel: "fl-dialog", viewport: "fl-dialog-viewport", away: "bottom" } as const;

/**
 * What it shows: a `DialogHeader`, anything, and a `DialogFooter`. For Enter to send it, put these in a `<form>`.
 * For another width than 520 pixels: `style={{ width: 720 }}`.
 */
export const DialogContent = (props: PanelContentProps) => <PanelContent {...props} look={LOOK} />;
export const DialogHeader = part("DialogHeader", "div", "fl-dialog-header");
export const DialogTitle = PanelTitle;
export const DialogDescription = PanelDescription;
/** The buttons, at the bottom right. */
export const DialogFooter = part("DialogFooter", "div", "fl-dialog-footer");
