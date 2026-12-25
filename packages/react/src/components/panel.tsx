import { Drawer } from "@base-ui/react/drawer";
import { createContext, use, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { authorError, reportToAuthor } from "../author-error.ts";
import { classNames } from "../class-names.ts";
import { PHONE, TOUCH, useMedia } from "../hooks/use-media.ts";
import { asElement, type AsElement } from "./as-element.ts";
import { Icon } from "./icon.tsx";

/** What `<Dialog>` and `<Sheet>` have in common: something above the page, which the focus stays in. */
export interface PanelProps {
  open?: boolean;
  defaultOpen?: boolean;
  /** Called with false for Escape, the close button, a click outside, or a swipe on a phone. */
  onOpenChange?(open: boolean): void;
  children?: ReactNode;
}

export type Side = "top" | "right" | "bottom" | "left";

interface PanelState {
  open: boolean;
  /** Where the content goes when it is swiped away. */
  setAway(side: Side): void;
}

const PanelContext = createContext<PanelState | null>(null);

const DIRECTIONS = { top: "up", right: "right", bottom: "down", left: "left" } as const;

/** On a phone it comes up from the bottom, and can be swiped down again. */
export function Panel({ open: given, defaultOpen = false, onOpenChange, children }: PanelProps) {
  const [own, setOwn] = useState(defaultOpen);
  const [away, setAway] = useState<Side>("bottom");
  const phone = useMedia(PHONE);
  const open = given ?? own;
  const state = useMemo(() => ({ open, setAway }), [open]);
  const change = (next: boolean) => {
    setOwn(next);
    onOpenChange?.(next);
  };
  return (
    <PanelContext value={state}>
      <Drawer.Root open={open} onOpenChange={change} swipeDirection={phone ? "down" : DIRECTIONS[away]}>
        {children}
      </Drawer.Root>
    </PanelContext>
  );
}

export interface PanelButtonProps extends Omit<ComponentProps<"button">, "children">, AsElement {}

export function PanelTrigger({ component, ...props }: PanelButtonProps & { component: string }) {
  return <Drawer.Trigger {...asElement(component, props)} />;
}

export function PanelClose({ component, ...props }: PanelButtonProps & { component: string }) {
  return <Drawer.Close {...asElement(component, props)} />;
}

export interface PanelContentProps extends ComponentProps<"div"> {
  /** The × in its corner. Without it, have a `Close` in the content. */
  showCloseButton?: boolean;
}

interface Look {
  /** `Dialog` or `Sheet`, whose content it is. */
  component: string;
  /** Classes of the content, and of what it is placed in. */
  panel: string;
  viewport: string;
  away: Side;
}

export function PanelContent({ look, showCloseButton = true, className, children, onSubmit, ...props }: PanelContentProps & { look: Look }) {
  const panel = use(PanelContext);
  if (!panel) throw authorError(`<${look.component}Content> belongs in a <${look.component}>.`);
  const { open, setAway } = panel;
  useLayoutEffect(() => setAway(look.away), [setAway, look.away]);

  // Its first field, or with a finger itself: the keyboard would cover half of what just opened.
  const popup = useRef<HTMLDivElement>(null);
  const firstFocus = useMedia(TOUCH) ? popup : true;

  // It shows what it did while it closes: the page often has nothing more to put in it.
  const shown = useRef(children);
  if (open) shown.current = children;
  return (
    <Drawer.VirtualKeyboardProvider>
      <Drawer.Portal>
        <Drawer.Backdrop className="fl-backdrop" />
        <Drawer.Viewport className={look.viewport}>
          <Drawer.Popup
            {...props}
            ref={popup}
            initialFocus={firstFocus}
            onSubmit={(event) => {
              onSubmit?.(event);
              // React passes events on to the components around the panel, and a form there is not the one sent.
              event.stopPropagation();
            }}
            className={classNames(look.panel, className)}
          >
            <div className="fl-dialog-handle" aria-hidden="true" />
            {/* A mouse selects the text in it, where a finger moves the panel. */}
            <Drawer.Content className="fl-dialog-content">{shown.current}</Drawer.Content>
            {/* Last, so that the focus starts at the first control of the content. */}
            {showCloseButton ? (
              <Drawer.Close className="fl-dialog-close" aria-label="Close">
                <Icon name="close" />
              </Drawer.Close>
            ) : null}
            {props["aria-label"] || props["aria-labelledby"] ? null : <NeedsTitle component={look.component} panel={popup} />}
          </Drawer.Popup>
        </Drawer.Viewport>
      </Drawer.Portal>
    </Drawer.VirtualKeyboardProvider>
  );
}

function NeedsTitle({ component, panel }: { component: string; panel: RefObject<HTMLElement | null> }) {
  useEffect(() => {
    if (!panel.current?.querySelector(".fl-dialog-title")) reportToAuthor(`A <${component}Content> needs a <${component}Title>, or an aria-label where none is to show.`);
  }, [component, panel]);
  return null;
}

export function PanelTitle({ className, ...props }: ComponentProps<"h2">) {
  return <Drawer.Title {...props} className={classNames("fl-dialog-title", className)} />;
}

export function PanelDescription({ className, ...props }: ComponentProps<"p">) {
  return <Drawer.Description {...props} className={classNames("fl-dialog-description", className)} />;
}
