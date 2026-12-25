import { Drawer } from "@base-ui/react/drawer";
import { useRef, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { reportToAuthor } from "../author-error.ts";
import { classNames } from "../class-names.ts";
import { PHONE, useMedia } from "../hooks/use-media.ts";
import { Icon } from "./icon.tsx";

/** What `<Dialog>` and `<Sheet>` have in common. */
export interface PanelProps {
  open: boolean;
  /** Escape, the close button, a click outside, or a swipe on a phone: set `open` to false. */
  onClose(): void;
  title?: ReactNode;
  description?: ReactNode;
  /** The buttons, at the bottom right. */
  footer?: ReactNode;
  /**
   * Makes the content and the footer a form, for Enter and a submit button to work:
   * `onSubmit={() => save.run()}`. The page is not left, so there is no need for `preventDefault()`.
   */
  onSubmit?(event: FormEvent<HTMLFormElement>): void;
  "aria-label"?: string;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}

interface Look {
  component: string;
  /** Classes of the panel, and of what it is placed in. */
  panel: string;
  viewport: string;
  /** Where it goes when it is swiped away, unless on a phone, where that is down. */
  away: "down" | "left" | "right";
}

/** Something above the page, which the focus stays in. On a phone it comes up from the bottom, and can be swiped down again. */
export function Panel({ look, open, onClose, onSubmit, className, style, ...content }: PanelProps & { look: Look }) {
  const phone = useMedia(PHONE);
  const label = content["aria-label"];
  if (open && content.title == null && !label) reportToAuthor(`A <${look.component}> needs a title, or an aria-label where none is to show.`);

  // A finger would only get the keyboard, over half of what it opened.
  const popup = useRef<HTMLDivElement>(null);
  const firstFocus = (openedBy: string) => (openedBy === "touch" ? popup.current : true);

  // It shows what it did while it closes: the page often has nothing more to put in it.
  const shown = useRef(content);
  if (open) shown.current = content;
  const parts = <Parts {...shown.current} />;
  return (
    <Drawer.Root open={open} onOpenChange={(next) => next || onClose()} swipeDirection={phone ? "down" : look.away}>
      <Drawer.VirtualKeyboardProvider>
        <Drawer.Portal>
          <Drawer.Backdrop className="fl-backdrop" />
          <Drawer.Viewport className={look.viewport}>
            <Drawer.Popup ref={popup} initialFocus={firstFocus} aria-label={label} className={classNames(look.panel, className)} style={style}>
              {onSubmit ? (
                <form className="fl-dialog-form" onSubmit={(event) => submit(event, onSubmit)}>
                  {parts}
                </form>
              ) : (
                parts
              )}
              {/* Last, so that the focus starts at the first control of the content. */}
              <Drawer.Close className="fl-dialog-close" aria-label="Close">
                <Icon name="close" />
              </Drawer.Close>
            </Drawer.Popup>
          </Drawer.Viewport>
        </Drawer.Portal>
      </Drawer.VirtualKeyboardProvider>
    </Drawer.Root>
  );
}

function Parts({ title, description, children, footer }: Pick<PanelProps, "title" | "description" | "children" | "footer">) {
  return (
    <>
      <div className="fl-dialog-handle" aria-hidden="true" />
      {title != null || description != null ? (
        <div className="fl-dialog-header">
          {title != null ? <Drawer.Title className="fl-dialog-title">{title}</Drawer.Title> : null}
          {description != null ? <Drawer.Description className="fl-dialog-description">{description}</Drawer.Description> : null}
        </div>
      ) : null}
      {/* A mouse selects the text in it, where a finger moves the panel. */}
      {children != null ? <Drawer.Content className="fl-dialog-body">{children}</Drawer.Content> : null}
      {footer != null ? <div className="fl-dialog-footer">{footer}</div> : null}
    </>
  );
}

function submit(event: FormEvent<HTMLFormElement>, onSubmit: (event: FormEvent<HTMLFormElement>) => void): void {
  event.preventDefault();
  // React passes events on to the components around the panel, and a form there is not the one sent.
  event.stopPropagation();
  onSubmit(event);
}
