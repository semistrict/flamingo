import { Toast as ToastPrimitive } from "@base-ui/react/toast";
import { CheckCircle2, AlertCircle, X } from "lucide-react";
import type * as React from "react";
import { cn } from "@/lib/utils";

export const toastManager = ToastPrimitive.createToastManager();

export function ToastProvider({ children }: { children: React.ReactNode }) {
  return (
    <ToastPrimitive.Provider toastManager={toastManager} timeout={4500}>
      {children}
      <ToastViewport />
    </ToastPrimitive.Provider>
  );
}

function ToastViewport() {
  const { toasts } = ToastPrimitive.useToastManager();
  return (
    <ToastPrimitive.Portal>
      <ToastPrimitive.Viewport className="fixed right-4 bottom-4 z-50 flex w-[min(92vw,380px)] flex-col gap-2 pb-[env(safe-area-inset-bottom)] outline-none sm:right-5 sm:bottom-5">
        {toasts.map((toast) => {
          const isError = toast.type === "error";
          return (
            <ToastPrimitive.Root
              key={toast.id}
              toast={toast}
              className={cn(
                "flex items-start gap-2.5 rounded-xl border bg-popover/95 px-3.5 py-3 text-sm text-popover-foreground shadow-xl backdrop-blur-md transition-all data-[ending-style]:translate-y-2 data-[ending-style]:opacity-0 data-[starting-style]:translate-y-2 data-[starting-style]:opacity-0",
                isError ? "border-rose-500/50" : "border-emerald-500/45",
              )}
            >
              {isError ? (
                <AlertCircle className="mt-0.5 size-4 shrink-0 text-rose-600 dark:text-rose-400" />
              ) : (
                <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              )}
              <div className="min-w-0 flex-1">
                {toast.title && (
                  <ToastPrimitive.Title className="font-medium text-foreground">
                    {toast.title}
                  </ToastPrimitive.Title>
                )}
                {toast.description && (
                  <ToastPrimitive.Description className="mt-0.5 text-xs text-muted-foreground">
                    {toast.description}
                  </ToastPrimitive.Description>
                )}
              </div>
              <ToastPrimitive.Close
                aria-label="Dismiss"
                className="rounded-md p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <X className="size-3.5" />
              </ToastPrimitive.Close>
            </ToastPrimitive.Root>
          );
        })}
      </ToastPrimitive.Viewport>
    </ToastPrimitive.Portal>
  );
}
