import { Tooltip as Base } from "@base-ui/react/tooltip";
import { createContext, use, useId, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { asElement, type AsElement } from "./as-element.ts";
import { reportMisnamed } from "./misnamed.ts";
import { placed, type OpenProps, type PopupProps } from "./popup.ts";

const TooltipContext = createContext<{ id: string; open: boolean } | null>(null);
/** Whether a `<TooltipProvider>` says how long to wait. */
const ProvidedContext = createContext(false);

export interface TooltipProps extends OpenProps {
  children?: ReactNode;
}

/** A few words about an element, on hover and focus: a `TooltipTrigger` around that element, and a `TooltipContent`. */
export function Tooltip({ open: given, defaultOpen = false, onOpenChange, children, ...props }: TooltipProps) {
  reportMisnamed("Tooltip", props, { content: "<TooltipContent> in it, beside a <TooltipTrigger>" });
  const id = useId();
  const [own, setOwn] = useState(defaultOpen);
  const open = given ?? own;
  const state = useMemo(() => ({ id, open }), [id, open]);
  const change = (next: boolean) => {
    setOwn(next);
    onOpenChange?.(next);
  };
  return (
    <TooltipContext value={state}>
      <Base.Root open={open} onOpenChange={change}>
        {children}
      </Base.Root>
    </TooltipContext>
  );
}

export interface TooltipTriggerProps extends Omit<ComponentProps<"button">, "children">, AsElement {
  /** Milliseconds of hovering until it shows. */
  delay?: number;
}

/** What it is about: `<TooltipTrigger render={<Button size="icon" aria-label="Delete" />}><Trash2 /></TooltipTrigger>`. */
export function TooltipTrigger({ delay, ...props }: TooltipTriggerProps) {
  const provided = use(ProvidedContext);
  const tooltip = use(TooltipContext);
  // An empty title keeps an icon button from showing the browser's own tooltip as well.
  return <Base.Trigger title="" aria-describedby={tooltip?.open ? tooltip.id : undefined} delay={delay ?? (provided ? undefined : 400)} {...asElement("TooltipTrigger", props)} />;
}

/** Text. It cannot be clicked, and touch screens do not show it: put nothing in it that is needed. */
export function TooltipContent({ side = "top", className, ...props }: PopupProps) {
  const tooltip = use(TooltipContext);
  const [place, popup] = placed({ side, ...props });
  return (
    <Base.Portal>
      <Base.Positioner {...place}>
        <Base.Popup id={tooltip?.id} role="tooltip" {...popup} className={classNames("fl-popup fl-tooltip", className)} />
      </Base.Positioner>
    </Base.Portal>
  );
}

export interface TooltipProviderProps {
  /** Milliseconds, for all tooltips in it. */
  delay?: number;
  children?: ReactNode;
}

/** Not needed. Around several tooltips, the next one shows at once after the first. */
export function TooltipProvider({ delay = 400, children }: TooltipProviderProps) {
  return (
    <ProvidedContext value>
      <Base.Provider delay={delay}>{children}</Base.Provider>
    </ProvidedContext>
  );
}
