import type * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const alertVariants = cva(
  "flex items-start justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-sm",
  {
    variants: {
      variant: {
        default: "border-border bg-muted/40 text-foreground",
        success: "border-emerald-500/35 bg-emerald-500/10 text-emerald-800 dark:text-emerald-100",
        destructive: "border-rose-500/40 bg-rose-500/10 text-rose-800 dark:text-rose-100",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export type AlertProps = React.ComponentProps<"div"> & VariantProps<typeof alertVariants>;

export function Alert({ className, variant, ...props }: AlertProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-slot="alert"
      className={cn(alertVariants({ variant }), className)}
      {...props}
    />
  );
}
