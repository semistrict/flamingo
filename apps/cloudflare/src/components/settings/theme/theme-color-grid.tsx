import type { Dispatch, SetStateAction } from "react";
import type { ThemeColorKey, ThemeColorOverrides } from "@flamingo/protocol";
import { Input } from "@/components/ui/input";
import { EDITABLE_COLOR_FIELDS } from "./theme-fields";

export function ThemeColorGrid({
  activeMode,
  activeColors,
  setActiveColors,
  previewVar,
  disabled,
}: {
  activeMode: "dark" | "light";
  activeColors: ThemeColorOverrides;
  setActiveColors: Dispatch<SetStateAction<ThemeColorOverrides>>;
  previewVar: (key: ThemeColorKey, cssVar: string) => string | undefined;
  disabled: boolean;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {EDITABLE_COLOR_FIELDS.map((field) => {
        const value = activeColors[field.key] ?? "";
        return (
          <label key={`${activeMode}-${field.key}`} className="space-y-1.5 text-xs">
            <span className="flex items-center justify-between font-medium text-muted-foreground">
              <span>{field.label}</span>
              <code className="font-mono text-[10px] opacity-80">{field.cssVar}</code>
            </span>
            <div className="flex items-center gap-1.5">
              <span
                className="size-8 shrink-0 rounded-md border border-border"
                style={{ background: previewVar(field.key, field.cssVar) }}
              />
              <Input
                value={value}
                onChange={(e) =>
                  setActiveColors((prev) => ({ ...prev, [field.key]: e.target.value }))
                }
                placeholder={field.placeholder}
                disabled={disabled}
                className="font-mono text-xs"
              />
            </div>
          </label>
        );
      })}
    </div>
  );
}
