import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "@tanstack/react-router";
import { Loader2, Moon, Palette, RotateCcw, Save, Sun } from "lucide-react";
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
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { toastManager } from "@/components/ui/toast";
import { formatApiError } from "@/lib/api-error.ts";

interface OrgThemeCardProps {
  orgName: string;
  isOrgAdmin: boolean;
  initialTheme: ResolvedOrgTheme;
  onThemeChange?: (next: ResolvedOrgTheme) => void;
}

const EDITABLE_COLOR_FIELDS: ReadonlyArray<{
  key: ThemeColorKey;
  cssVar: string;
  label: string;
  placeholder: string;
}> = [
  { key: "primary", cssVar: "--primary", label: "Primary", placeholder: "e.g. #e5487f or oklch(0.69 0.21 355)" },
  { key: "primaryForeground", cssVar: "--primary-foreground", label: "Primary Text", placeholder: "e.g. #ffffff" },
  { key: "background", cssVar: "--background", label: "Background", placeholder: "e.g. #11131a" },
  { key: "foreground", cssVar: "--foreground", label: "Foreground", placeholder: "e.g. #f4f4f8" },
  { key: "card", cssVar: "--card", label: "Card Surface", placeholder: "e.g. #181a24" },
  { key: "border", cssVar: "--border", label: "Border", placeholder: "e.g. #2b2f40" },
];

function initialDarkColors(theme: ResolvedOrgTheme): ThemeColorOverrides {
  return { ...(theme.config?.colors ?? {}), ...(theme.config?.darkColors ?? {}) };
}

function initialLightColors(theme: ResolvedOrgTheme): ThemeColorOverrides {
  return { ...(theme.config?.colors ?? {}), ...(theme.config?.lightColors ?? {}) };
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

        {/* Live mini preview */}
        <div
          className="rounded-lg border p-4 transition-colors"
          style={{
            background: previewVar("background", "--background"),
            color: previewVar("foreground", "--foreground"),
            borderColor: previewVar("border", "--border"),
            fontFamily: fontSans.trim() || previewPalette["--font-sans"],
            borderRadius: radius.trim() || previewPalette["--radius"],
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-sm font-semibold">
                Live Preview ({activeMode === "light" ? "Light" : "Dark"}) — {orgName}
              </div>
              <div className="text-xs opacity-75">
                Pages using <code>var(--background)</code>, <code>var(--card)</code>, and{" "}
                <code>var(--primary)</code> match automatically.
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span
                className="inline-flex items-center px-3 py-1.5 text-xs font-medium"
                style={{
                  background: previewVar("primary", "--primary"),
                  color: previewVar("primaryForeground", "--primary-foreground"),
                  borderRadius: radius.trim() || previewPalette["--radius"],
                }}
              >
                Primary Action
              </span>
              <span
                className="inline-flex items-center border px-3 py-1.5 text-xs font-medium"
                style={{
                  background: previewVar("card", "--card"),
                  borderColor: previewVar("border", "--border"),
                  borderRadius: radius.trim() || previewPalette["--radius"],
                }}
              >
                Card
              </span>
            </div>
          </div>
        </div>

        <form onSubmit={handleSave} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5 text-xs">
              <span className="block font-medium text-muted-foreground">Appearance</span>
              <SelectField
                aria-label="Appearance"
                value={appearance}
                onValueChange={(next) => {
                  setAppearance(next);
                  if (next !== "system") setPreviewMode(next);
                }}
                disabled={!isOrgAdmin || saving || resetting}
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
                onChange={(e) => setRadius(e.target.value)}
                placeholder="0.625rem"
                disabled={!isOrgAdmin || saving || resetting}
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
                  onClick={() => setPreviewMode("dark")}
                >
                  <Moon className="size-3" />
                  <span>Dark</span>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={activeMode === "light" ? "default" : "ghost"}
                  onClick={() => setPreviewMode("light")}
                >
                  <Sun className="size-3" />
                  <span>Light</span>
                </Button>
              </div>
            </div>
          )}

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
                      disabled={!isOrgAdmin || saving || resetting}
                      className="font-mono text-xs"
                    />
                  </div>
                </label>
              );
            })}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1.5 text-xs">
              <span className="font-medium text-muted-foreground">Sans Font (--font-sans)</span>
              <Input
                value={fontSans}
                onChange={(e) => setFontSans(e.target.value)}
                placeholder='"Inter", system-ui, sans-serif'
                disabled={!isOrgAdmin || saving || resetting}
                className="font-mono text-xs"
              />
            </label>
            <label className="space-y-1.5 text-xs">
              <span className="font-medium text-muted-foreground">Mono Font (--font-mono)</span>
              <Input
                value={fontMono}
                onChange={(e) => setFontMono(e.target.value)}
                placeholder='ui-monospace, "SF Mono", monospace'
                disabled={!isOrgAdmin || saving || resetting}
                className="font-mono text-xs"
              />
            </label>
          </div>

          <label className="block space-y-1.5 text-xs">
            <span className="font-medium text-muted-foreground">
              Google Fonts (one per line, served via Flamingo&apos;s /fonts proxy)
            </span>
            <Textarea
              value={googleFonts}
              onChange={(e) => setGoogleFonts(e.target.value)}
              placeholder={"Plus Jakarta Sans:wght@400;600;700\nJetBrains Mono:wght@400;500"}
              rows={2}
              disabled={!isOrgAdmin || saving || resetting}
              className="font-mono text-xs"
            />
          </label>

          <label className="block space-y-1.5 text-xs">
            <span className="font-medium text-muted-foreground">
              Agent Design Guidelines (Markdown returned by org_inspect)
            </span>
            <Textarea
              value={guidelines}
              onChange={(e) => setGuidelines(e.target.value)}
              placeholder="e.g. Prefer crisp tables with tabular numerals, left sidebar navigation, and concise titles."
              rows={3}
              disabled={!isOrgAdmin || saving || resetting}
              className="text-xs"
            />
          </label>

          <label className="block space-y-1.5 text-xs">
            <span className="font-medium text-muted-foreground">
              Custom CSS (optional, appended after Flamingo base styles)
            </span>
            <Textarea
              value={customCss}
              onChange={(e) => setCustomCss(e.target.value)}
              placeholder=".brand-pill { border: 1px solid var(--primary); }"
              rows={3}
              disabled={!isOrgAdmin || saving || resetting}
              className="font-mono text-xs"
            />
          </label>

          {resolved.config?.stylesheets && resolved.config.stylesheets.length > 0 && (
            <div className="rounded-lg border border-border/80 bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
              <div className="font-medium text-foreground">
                Preserved token stylesheets ({resolved.config.stylesheets.length})
              </div>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {resolved.config.stylesheets.map((sheet) => (
                  <code
                    key={sheet}
                    className="rounded border border-border/70 bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-foreground/90"
                  >
                    {sheet}
                  </code>
                ))}
              </div>
            </div>
          )}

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
