import { Moon, Sun } from "lucide-react";
import type { ThemeAppearance } from "@flamingo/protocol";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select";

export function ThemeAppearanceControls({
  appearance,
  onAppearanceChange,
  activeMode,
  onPreviewModeChange,
  radius,
  onRadiusChange,
  disabled,
}: {
  appearance: ThemeAppearance;
  onAppearanceChange: (next: ThemeAppearance) => void;
  activeMode: "dark" | "light";
  onPreviewModeChange: (next: "dark" | "light") => void;
  radius: string;
  onRadiusChange: (next: string) => void;
  disabled: boolean;
}) {
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5 text-xs">
          <span className="block font-medium text-muted-foreground">Appearance</span>
          <SelectField
            aria-label="Appearance"
            value={appearance}
            onValueChange={onAppearanceChange}
            disabled={disabled}
            options={[
              {
                value: "system",
                label: "System (default — follows viewer preference + toggle)",
              },
              { value: "dark", label: "Dark only" },
              { value: "light", label: "Light only" },
            ]}
          />
        </div>
        <label className="space-y-1.5 text-xs">
          <span className="font-medium text-muted-foreground">Border Radius (--radius)</span>
          <Input
            value={radius}
            onChange={(e) => onRadiusChange(e.target.value)}
            placeholder="0.625rem"
            disabled={disabled}
          />
        </label>
      </div>

      {appearance === "system" && (
        <div className="flex items-center justify-between rounded-lg border border-border/80 bg-muted/30 px-3 py-2">
          <span className="text-xs text-muted-foreground">
            Editing <strong className="text-foreground">{activeMode === "light" ? "Light" : "Dark"}</strong> palette
          </span>
          <div className="inline-flex items-center gap-1 rounded-md border border-border bg-background p-0.5">
            <Button
              type="button"
              size="xs"
              variant={activeMode === "dark" ? "default" : "ghost"}
              onClick={() => onPreviewModeChange("dark")}
            >
              <Moon className="size-3" />
              <span>Dark</span>
            </Button>
            <Button
              type="button"
              size="xs"
              variant={activeMode === "light" ? "default" : "ghost"}
              onClick={() => onPreviewModeChange("light")}
            >
              <Sun className="size-3" />
              <span>Light</span>
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
