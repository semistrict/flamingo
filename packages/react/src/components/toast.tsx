import { Toast } from "@base-ui/react/toast";
import { useEffect, type ReactNode } from "react";
import { authorError } from "../author-error.ts";
import { classNames } from "../class-names.ts";
import { Icon } from "./icon.tsx";

type Variant = "default" | "success" | "warning" | "error";

export interface ToastOptions {
  title: ReactNode;
  description?: ReactNode;
  variant?: Variant;
  /** How long it stays, in milliseconds. 0 keeps it until the viewer closes it. */
  duration?: number;
}

const ICONS = { default: "info", success: "success", warning: "warning", error: "error" } as const;

const manager = Toast.createToastManager<{ variant: Variant }>();
let shown = false;

/** Say in a corner of the page what happened: `toast("Saved")`, `toast({ title: "Not sent", variant: "error" })`. */
export function toast(message: string | ToastOptions): { dismiss(): void } {
  if (!shown) throw authorError("toast() works once mount() shows the app: call it in an event handler or an effect.");
  const { title, description, variant = "default", duration = 4000 } = typeof message === "string" ? { title: message } : message;
  const id = manager.add({
    title,
    description,
    timeout: duration,
    // An error interrupts what a screen reader is saying.
    priority: variant === "error" ? "high" : "low",
    data: { variant },
  });
  return { dismiss: () => manager.close(id) };
}

/** Where toasts show. `mount()` renders it. */
export function ToastHost() {
  useEffect(() => {
    shown = true;
    return () => {
      shown = false;
    };
  }, []);
  return (
    <Toast.Provider toastManager={manager} limit={5}>
      <Toast.Portal>
        <Toast.Viewport className="fl-toast-viewport">
          <Toasts />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}

function Toasts() {
  const { toasts } = Toast.useToastManager<{ variant: Variant }>();
  return toasts.map((item) => {
    const variant = item.data?.variant ?? "default";
    return (
      <Toast.Root key={item.id} toast={item} swipeDirection={["right", "down"]} className={classNames("fl-toast", `fl-toast-${variant}`)}>
        <span className="fl-toast-icon">
          <Icon name={ICONS[variant]} />
        </span>
        <Toast.Content className="fl-toast-content">
          <Toast.Title className="fl-toast-title" render={<div />} />
          <Toast.Description className="fl-toast-description" render={<div />} />
        </Toast.Content>
        <Toast.Close className="fl-toast-close" aria-label="Dismiss notification">
          <Icon name="close" size={13} />
        </Toast.Close>
      </Toast.Root>
    );
  });
}
