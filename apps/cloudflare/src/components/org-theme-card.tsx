import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "@tanstack/react-router";
import { Loader2, Palette, RotateCcw, Save } from "lucide-react";
import type {
  OrgThemeInput,
  ResolvedOrgTheme,
  ThemeAppearance,
  ThemeColorKey,
  ThemeColorOverrides,
} from "@flamingo/protocol";
import { buildOrgThemePayload } from "@/components/console-ux-helpers.ts";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { toastManager } from "@/components/ui/toast";
import { formatApiError } from "@/lib/api-error.ts";
import { ThemeAppearanceControls } from "./settings/theme/theme-appearance-controls";
import { ThemeColorGrid } from "./settings/theme/theme-color-grid";
import { initialDarkColors, initialLightColors } from "./settings/theme/theme-fields";
import { ThemePreview } from "./settings/theme/theme-preview";
import { ThemeTypographyFields } from "./settings/theme/theme-typography-fields";

interface OrgThemeCardProps {
  orgName: string;
  isOrgAdmin: boolean;
  initialTheme: ResolvedOrgTheme;
  onThemeChange?: (next: ResolvedOrgTheme) => void;
}

export function OrgThemeCard({ orgName, isOrgAdmin, initialTheme, onThemeChange }: OrgThemeCardProps) {
  const router = useRouter();
  const [resolved, setResolved] = useState<ResolvedOrgTheme>(initialTheme);
  const [appearance, setAppearance] = useState<ThemeAppearance>(initialTheme.appearance);
  const [previewMode, setPreviewMode] = useState<"dark" | "light">(
    initialTheme.appearance === "light" ? "light" : "dark",
  );
  const [darkColors, setDarkColors] = useState<ThemeColorOverrides>(() => initialDarkColors(initialTheme));
  const [lightColors, setLightColors] = useState<ThemeColorOverrides>(() => initialLightColors(initialTheme));
  const [fontSans, setFontSans] = useState(initialTheme.config?.fonts?.sans ?? "");
  const [fontMono, setFontMono] = useState(initialTheme.config?.fonts?.mono ?? "");
  const [googleFonts, setGoogleFonts] = useState(
    (initialTheme.config?.fonts?.googleFonts ?? []).join("\n"),
  );
  const [radius, setRadius] = useState(initialTheme.config?.radius ?? "");
  const [guidelines, setGuidelines] = useState(initialTheme.config?.guidelines ?? "");
  const [customCss, setCustomCss] = useState(initialTheme.config?.customCss ?? "");
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeMode: "dark" | "light" =
    appearance === "system" ? previewMode : appearance;
  const activeColors = activeMode === "light" ? lightColors : darkColors;
  const setActiveColors = activeMode === "light" ? setLightColors : setDarkColors;

  const previewPalette = activeMode === "light" ? resolved.variables.light : resolved.variables.dark;
  const previewVar = (key: ThemeColorKey, cssVar: string) =>
    activeColors[key]?.trim() || previewPalette[cssVar];

  function applyResolved(next: ResolvedOrgTheme) {
    setResolved(next);
    setAppearance(next.appearance);
    if (next.appearance !== "system") setPreviewMode(next.appearance);
    setDarkColors(initialDarkColors(next));
    setLightColors(initialLightColors(next));
    setFontSans(next.config?.fonts?.sans ?? "");
    setFontMono(next.config?.fonts?.mono ?? "");
    setGoogleFonts((next.config?.fonts?.googleFonts ?? []).join("\n"));
    setRadius(next.config?.radius ?? "");
    setGuidelines(next.config?.guidelines ?? "");
    setCustomCss(next.config?.customCss ?? "");
  }

  useEffect(() => {
    if (
      initialTheme.version !== resolved.version ||
      initialTheme.updatedAt !== resolved.updatedAt ||
      initialTheme.customized !== resolved.customized
    ) {
      applyResolved(initialTheme);
    }
  }, [initialTheme, resolved.version, resolved.updatedAt, resolved.customized]);

  function buildPayload(): OrgThemeInput {
    return buildOrgThemePayload(
      {
        appearance,
        darkColors,
        lightColors,
        fontSans,
        fontMono,
        googleFonts,
        radius,
        guidelines,
        customCss,
      },
      resolved.config,
    );
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!isOrgAdmin || saving || resetting) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/console/org/theme", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ theme: buildPayload() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = formatApiError(data, res.status);
        setError(msg);
        toastManager.add({ title: "Failed to save theme", description: msg, type: "error" });
        return;
      }
      const nextTheme = data as ResolvedOrgTheme;
      applyResolved(nextTheme);
      onThemeChange?.(nextTheme);
      void router.invalidate();
      toastManager.add({
        title: "Saved organization styling",
        description: "All hosted pages in this organization now inherit this theme.",
        type: "success",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      setError(msg);
    } finally {
      setSaving(false);
    }
  }

  async function handleReset() {
    if (!isOrgAdmin || saving || resetting) return;
    setResetting(true);
    setError(null);
    try {
      const res = await fetch("/api/console/org/theme", { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = formatApiError(data, res.status);
        setError(msg);
        toastManager.add({ title: "Failed to reset theme", description: msg, type: "error" });
        return;
      }
      const nextTheme = data as ResolvedOrgTheme;
      applyResolved(nextTheme);
      onThemeChange?.(nextTheme);
      void router.invalidate();
      toastManager.add({
        title: "Reset to native Flamingo styling",
        description: "Hosted pages now use Flamingo's default theme.",
        type: "success",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      setError(msg);
    } finally {
      setResetting(false);
    }
  }

  const controlsDisabled = !isOrgAdmin || saving || resetting;

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            <Palette className="size-4 text-primary" />
            Hosted Page Styling
          </CardTitle>
          <Badge variant={resolved.customized ? "default" : "secondary"}>
            {resolved.customized ? `Custom (v${resolved.version})` : "Flamingo Default"}
          </Badge>
        </div>
        <CardDescription>
          Every <code className="font-mono text-xs">flamingo:pages</code> site in{" "}
          <strong className="text-foreground">{orgName}</strong> automatically inherits these{" "}
          <code className="font-mono text-xs">:root</code> CSS variables and base styles. Choose{" "}
          <strong className="text-foreground">System</strong> to define separate Dark &amp; Light
          palettes that follow each viewer&apos;s OS preference.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!isOrgAdmin && (
          <Alert>
            <div>
              Only organization <strong className="text-foreground">admins</strong> can customize
              organization styling. You can inspect the active settings below.
            </div>
          </Alert>
        )}

        <ThemePreview
          orgName={orgName}
          activeMode={activeMode}
          fontSans={fontSans}
          radius={radius}
          previewPalette={previewPalette}
          previewVar={previewVar}
        />

        <form onSubmit={handleSave} className="space-y-4">
          <ThemeAppearanceControls
            appearance={appearance}
            onAppearanceChange={(next) => {
              setAppearance(next);
              if (next !== "system") setPreviewMode(next);
            }}
            activeMode={activeMode}
            onPreviewModeChange={setPreviewMode}
            radius={radius}
            onRadiusChange={setRadius}
            disabled={controlsDisabled}
          />

          <ThemeColorGrid
            activeMode={activeMode}
            activeColors={activeColors}
            setActiveColors={setActiveColors}
            previewVar={previewVar}
            disabled={controlsDisabled}
          />

          <ThemeTypographyFields
            fontSans={fontSans}
            onFontSansChange={setFontSans}
            fontMono={fontMono}
            onFontMonoChange={setFontMono}
            googleFonts={googleFonts}
            onGoogleFontsChange={setGoogleFonts}
            guidelines={guidelines}
            onGuidelinesChange={setGuidelines}
            customCss={customCss}
            onCustomCssChange={setCustomCss}
            stylesheets={resolved.config?.stylesheets}
            disabled={controlsDisabled}
          />

          {error && <Alert variant="destructive">{error}</Alert>}

          {isOrgAdmin && (
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" disabled={saving || resetting}>
                {saving ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    <span>Saving…</span>
                  </>
                ) : (
                  <>
                    <Save className="size-4" />
                    <span>Save Styling</span>
                  </>
                )}
              </Button>
              {resolved.customized && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleReset}
                  disabled={saving || resetting}
                >
                  {resetting ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <RotateCcw className="size-4" />
                  )}
                  <span>Reset to Flamingo Default</span>
                </Button>
              )}
            </div>
          )}
        </form>
      </CardContent>
    </Card>
  );
}
