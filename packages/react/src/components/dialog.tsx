import { Dialog as Base } from "@base-ui/react/dialog";
import type { CSSProperties, FormEvent, ReactNode } from "react";
import { reportToAuthor } from "../author-error.ts";
import { classNames } from "../class-names.ts";
import { Icon } from "./icon.tsx";

export interface DialogProps {
  open: boolean;
  /** Escape, the close button, or a click outside: set `open` to false. */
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
  /** For another width than 520 pixels: `style={{ width: 720 }}`. */
  style?: CSSProperties;
  children?: ReactNode;
}

/** Something to finish or close before going on. The focus goes to its first control, and back when it closes. */
export function Dialog({ open, onClose, title, description, footer, onSubmit, className, style, children, ...props }: DialogProps) {
  const label = props["aria-label"];
  if (open && title == null && !label) reportToAuthor("A <Dialog> needs a title, or an aria-label where none is to show.");
  const content = (
    <>
      {children != null ? <div className="fl-dialog-body">{children}</div> : null}
      {footer != null ? <div className="fl-dialog-footer">{footer}</div> : null}
    </>
  );
  return (
    <Base.Root open={open} onOpenChange={(next) => next || onClose()}>
      <Base.Portal>
        <Base.Backdrop className="fl-backdrop" />
        <Base.Viewport className="fl-dialog-viewport">
          <Base.Popup aria-label={label} className={classNames("fl-dialog", className)} style={style}>
            {title != null || description != null ? (
              <div className="fl-dialog-header">
                {title != null ? <Base.Title className="fl-dialog-title">{title}</Base.Title> : null}
                {description != null ? <Base.Description className="fl-dialog-description">{description}</Base.Description> : null}
              </div>
            ) : null}
            {onSubmit ? (
              <form className="fl-dialog-form" onSubmit={(event) => submit(event, onSubmit)}>
                {content}
              </form>
            ) : (
              content
            )}
            {/* Last, so that the focus starts at the first control of the content. */}
            <Base.Close className="fl-dialog-close" aria-label="Close">
              <Icon name="close" />
            </Base.Close>
          </Base.Popup>
        </Base.Viewport>
      </Base.Portal>
    </Base.Root>
  );
}

function submit(event: FormEvent<HTMLFormElement>, onSubmit: (event: FormEvent<HTMLFormElement>) => void): void {
  event.preventDefault();
  // React passes events on to the components around the dialog, and a form there is not the one sent.
  event.stopPropagation();
  onSubmit(event);
}
