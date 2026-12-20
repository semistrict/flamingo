import { SITE_APPEARANCE_MESSAGE, type ThemeAppearance } from "@flamingo/protocol";

export const APPEARANCE_STORAGE_KEY = "flamingo:appearance";

export function readAppearancePreference(): ThemeAppearance {
  try {
    const raw = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    if (raw === "dark" || raw === "light" || raw === "system") return raw;
  } catch {
    // Ignore storage failures.
  }
  return "system";
}

export function saveAppearancePreference(next: ThemeAppearance): void {
  try {
    if (next === "system") localStorage.removeItem(APPEARANCE_STORAGE_KEY);
    else localStorage.setItem(APPEARANCE_STORAGE_KEY, next);
  } catch {
    // Ignore storage failures.
  }
}

export interface ShellAppearanceController {
  readonly canToggle: boolean;
  getPreference(): ThemeAppearance;
  effective(): ThemeAppearance;
  applyShell(): void;
  pushToFrame(): void;
  setPreference(next: ThemeAppearance): void;
}

export function createAppearanceController(opts: {
  configAppearance: ThemeAppearance | undefined;
  sandboxBase: string;
  getFrame: () => HTMLIFrameElement;
}): ShellAppearanceController {
  const canToggle = opts.configAppearance === "system";
  let preference: ThemeAppearance = canToggle ? readAppearancePreference() : "system";

  function applyShell(): void {
    if (!canToggle) return;
    if (preference === "dark" || preference === "light") {
      document.documentElement.dataset.flamingoAppearance = preference;
    } else {
      delete document.documentElement.dataset.flamingoAppearance;
    }
  }

  function pushToFrame(): void {
    const frameWindow = opts.getFrame().contentWindow;
    if (!canToggle || !frameWindow) return;
    frameWindow.postMessage(
      { type: SITE_APPEARANCE_MESSAGE, sandboxBase: opts.sandboxBase, appearance: preference },
      "*",
    );
  }

  return {
    canToggle,
    getPreference: () => preference,
    effective: () => (canToggle ? preference : (opts.configAppearance ?? "system")),
    applyShell,
    pushToFrame,
    setPreference(next: ThemeAppearance): void {
      preference = next;
      saveAppearancePreference(preference);
      applyShell();
      pushToFrame();
    },
  };
}
