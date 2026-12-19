import { useCallback, useEffect, useState } from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import type { ThemeAppearance } from "@flamingo/protocol";
import { Button, type ButtonProps } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  Menu,
  MenuContent,
  MenuGroupLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@/components/ui/menu";

/** Shared localStorage key used by both Console and Hosted Sites (`browser/shell.ts`). */
export const APPEARANCE_STORAGE_KEY = "flamingo:appearance";

const APPEARANCE_EVENT = "flamingo:appearance-change";
const DARK_THEME_COLOR = "#0d0f18";
const LIGHT_THEME_COLOR = "#f8f9fc";

/** Inline pre-hydration script run in `<head>` to apply appearance with zero dark↔light flash. */
export const APPEARANCE_INIT_SCRIPT = `(function(){try{var p=localStorage.getItem("${APPEARANCE_STORAGE_KEY}");var d=document.documentElement;var l=window.matchMedia&&window.matchMedia("(prefers-color-scheme: light)").matches;if(p==="light"||p==="dark"){d.dataset.flamingoAppearance=p;}else{delete d.dataset.flamingoAppearance;p="system";}var isDark=p==="dark"||(p==="system"&&!l);d.classList.toggle("dark",isDark);var m=document.querySelector('meta[name="theme-color"]');if(m)m.setAttribute("content",isDark?"${DARK_THEME_COLOR}":"${LIGHT_THEME_COLOR}");}catch(e){}})();`;

export function readAppearancePreference(): ThemeAppearance {
  if (typeof window === "undefined") return "system";
  try {
    const raw = window.localStorage.getItem(APPEARANCE_STORAGE_KEY);
    if (raw === "dark" || raw === "light" || raw === "system") return raw;
  } catch {
    // Ignore storage access failures.
  }
  return "system";
}

function resolveEffectiveAppearance(pref: ThemeAppearance): "light" | "dark" {
  if (pref === "light" || pref === "dark") return pref;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return "dark";
}

export function applyDocumentAppearance(pref: ThemeAppearance): "light" | "dark" {
  const effective = resolveEffectiveAppearance(pref);
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (pref === "light" || pref === "dark") {
      root.dataset.flamingoAppearance = pref;
    } else {
      delete root.dataset.flamingoAppearance;
    }
    root.classList.toggle("dark", effective === "dark");
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
      themeMeta.setAttribute(
        "content",
        effective === "dark" ? DARK_THEME_COLOR : LIGHT_THEME_COLOR,
      );
    }
  }
  return effective;
}

export function setAppearancePreference(next: ThemeAppearance): void {
  if (typeof window !== "undefined") {
    try {
      if (next === "system") {
        window.localStorage.removeItem(APPEARANCE_STORAGE_KEY);
      } else {
        window.localStorage.setItem(APPEARANCE_STORAGE_KEY, next);
      }
    } catch {
      // Ignore storage access failures.
    }
  }
  applyDocumentAppearance(next);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<ThemeAppearance>(APPEARANCE_EVENT, { detail: next }));
  }
}

export function useAppearance(): {
  appearance: ThemeAppearance;
  resolved: "light" | "dark";
  setAppearance: (next: ThemeAppearance) => void;
} {
  const [appearance, setAppearanceState] = useState<ThemeAppearance>("system");
  const [resolved, setResolved] = useState<"light" | "dark">("dark");

  useEffect(() => {
    const sync = () => {
      const pref = readAppearancePreference();
      setAppearanceState(pref);
      setResolved(applyDocumentAppearance(pref));
    };
    sync();

    const onCustom = (e: Event) => {
      const pref = (e as CustomEvent<ThemeAppearance>).detail ?? readAppearancePreference();
      setAppearanceState(pref);
      setResolved(applyDocumentAppearance(pref));
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === APPEARANCE_STORAGE_KEY || e.key === null) sync();
    };
    const mq =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: light)")
        : null;
    const onMedia = () => {
      if (readAppearancePreference() === "system") sync();
    };

    window.addEventListener(APPEARANCE_EVENT, onCustom);
    window.addEventListener("storage", onStorage);
    mq?.addEventListener("change", onMedia);
    return () => {
      window.removeEventListener(APPEARANCE_EVENT, onCustom);
      window.removeEventListener("storage", onStorage);
      mq?.removeEventListener("change", onMedia);
    };
  }, []);

  const setAppearance = useCallback((next: ThemeAppearance) => {
    setAppearancePreference(next);
  }, []);

  return { appearance, resolved, setAppearance };
}

const OPTIONS: ReadonlyArray<{
  value: ThemeAppearance;
  label: string;
  Icon: typeof Sun;
}> = [
  { value: "system", label: "System", Icon: Monitor },
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
];

export function AppearanceToggle({
  className,
  variant = "ghost",
}: {
  className?: string;
  variant?: ButtonProps["variant"];
}) {
  const { appearance, resolved, setAppearance } = useAppearance();
  const ActiveIcon =
    appearance === "light" ? Sun : appearance === "dark" ? Moon : resolved === "light" ? Sun : Moon;
  const label =
    appearance === "system"
      ? `Appearance: System (${resolved === "light" ? "Light" : "Dark"})`
      : `Appearance: ${appearance === "light" ? "Light" : "Dark"}`;

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            variant={variant}
            size="sm"
            aria-label={label}
            title={label}
            className={cn(
              "h-8 w-8 rounded-lg px-0 text-muted-foreground hover:text-foreground",
              className,
            )}
          />
        }
      >
        <ActiveIcon className="size-3.5" />
      </MenuTrigger>
      <MenuContent align="end" className="min-w-36">
        <MenuRadioGroup
          value={appearance}
          onValueChange={(value) => {
            if (value === "system" || value === "light" || value === "dark") {
              setAppearance(value);
            }
          }}
        >
          <MenuGroupLabel>Appearance</MenuGroupLabel>
          {OPTIONS.map(({ value, label: optionLabel, Icon }) => (
            <MenuRadioItem key={value} value={value}>
              <Icon className="size-3.5 text-muted-foreground" />
              <span>{optionLabel}</span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}
