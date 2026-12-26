import { Toast } from "@base-ui/react/toast";
import { isValidElement, useEffect, type ReactNode } from "react";
import { authorError } from "../author-error.ts";
import { classNames } from "../class-names.ts";
import { Icon } from "./icon.tsx";

type Kind = "default" | "success" | "info" | "warning" | "error" | "loading";

export interface ToastOptions {
  /** Smaller, below the message. */
  description?: ReactNode;
  /** How long it stays, in milliseconds. `Infinity` keeps it until the viewer closes it. */
  duration?: number;
  /** A button in it, such as Undo. A click also closes the toast. */
  action?: { label: ReactNode; onClick(): void };
  /** That of a toast to change, in place of showing another. */
  id?: string;
}

const ICONS = { default: "info", info: "info", success: "success", warning: "warning", error: "error" } as const;

interface ToastData {
  kind: Kind;
}

const manager = Toast.createToastManager<ToastData>();
let shown = false;
const showing = new Set<string>();

function show(kind: Kind, title: ReactNode, { description, duration = kind === "loading" ? Infinity : 4000, action, id }: ToastOptions = {}): string {
  if (!shown) throw authorError("toast() works once mount() shows the app: call it in an event handler or an effect.");
  if (typeof title === "object" && title !== null && "title" in title && !isValidElement(title)) {
    throw authorError('toast() takes the message first: toast.success("Saved", { description: "Everyone sees it now" }).');
  }
  const press = action && (() => {
    action.onClick();
    manager.close(shownId);
  });
  let shownId = id;
  const toast = {
    title,
    description,
    timeout: Number.isFinite(duration) ? duration : 0,
    // An error interrupts what a screen reader is saying.
    priority: kind === "error" ? ("high" as const) : ("low" as const),
    actionProps: action && { children: action.label, onClick: press },
    data: { kind },
  };
  if (id !== undefined && showing.has(id)) {
    manager.update(id, toast);
    return id;
  }
  const added: string = manager.add({ ...toast, id, onRemove: () => void showing.delete(added) });
  shownId = added;
  showing.add(added);
  return added;
}

export interface PromiseToast<Result> {
  loading: ReactNode;
  success: ReactNode | ((result: Result) => ReactNode);
  error: ReactNode | ((error: unknown) => ReactNode);
}

type Show = (message: ReactNode, options?: ToastOptions) => string;

export interface Toaster extends Show {
  success: Show;
  info: Show;
  warning: Show;
  error: Show;
  loading: Show;
  /** One toast for something that takes a moment. For a write, `useAction()` does more. */
  promise<Result>(promise: Promise<Result> | (() => Promise<Result>), messages: PromiseToast<Result>): string;
  /** Close one by its id, or all of them. */
  dismiss(id?: string): void;
}

const showAs = (kind: Kind): Show => (message, options) => show(kind, message, options);

/** Say in a corner of the page what happened: `toast("Saved")`, `toast.error("Not sent", { description: "Try again" })`. */
export const toast: Toaster = Object.assign(showAs("default"), {
  success: showAs("success"),
  info: showAs("info"),
  warning: showAs("warning"),
  error: showAs("error"),
  loading: showAs("loading"),
  promise<Result>(promise: Promise<Result> | (() => Promise<Result>), { loading, success, error }: PromiseToast<Result>): string {
    const id = show("loading", loading);
    (typeof promise === "function" ? promise() : promise).then(
      (result) => show("success", typeof success === "function" ? success(result) : success, { id }),
      (cause: unknown) => show("error", typeof error === "function" ? error(cause) : error, { id }),
    );
    return id;
  },
  dismiss: (id?: string) => manager.close(id),
});

/** Where toasts show: the newest in front of the ones before, which come apart under the pointer. `mount()` renders it. */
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
        <Toast.Viewport className="fl-toaster">
          <Toasts />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}

function Toasts() {
  const { toasts } = Toast.useToastManager<ToastData>();
  return toasts.map((item) => {
    const kind = item.data?.kind ?? "default";
    return (
      <Toast.Root key={item.id} toast={item} swipeDirection={["right", "down"]} className={classNames("fl-toast", `fl-toast-${kind}`)}>
        <Toast.Content className="fl-toast-row">
          <span className="fl-toast-icon">{kind === "loading" ? <span className="fl-spinner" /> : <Icon name={ICONS[kind]} />}</span>
          <div className="fl-toast-content">
            <Toast.Title className="fl-toast-title" render={<div />} />
            <Toast.Description className="fl-toast-description" render={<div />} />
          </div>
          {item.actionProps ? <Toast.Action className="fl-btn fl-btn-sm" /> : null}
          <Toast.Close className="fl-toast-close" aria-label="Dismiss notification">
            <Icon name="close" size={13} />
          </Toast.Close>
        </Toast.Content>
      </Toast.Root>
    );
  });
}
