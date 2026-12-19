import type { ThemeColorKey } from "@flamingo/protocol";

export function ThemePreview({
  orgName,
  activeMode,
  fontSans,
  radius,
  previewPalette,
  previewVar,
}: {
  orgName: string;
  activeMode: "dark" | "light";
  fontSans: string;
  radius: string;
  previewPalette: Record<string, string>;
  previewVar: (key: ThemeColorKey, cssVar: string) => string | undefined;
}) {
  return (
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
  );
}
