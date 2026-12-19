import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

export function ThemeTypographyFields({
  fontSans,
  onFontSansChange,
  fontMono,
  onFontMonoChange,
  googleFonts,
  onGoogleFontsChange,
  guidelines,
  onGuidelinesChange,
  customCss,
  onCustomCssChange,
  stylesheets,
  disabled,
}: {
  fontSans: string;
  onFontSansChange: (value: string) => void;
  fontMono: string;
  onFontMonoChange: (value: string) => void;
  googleFonts: string;
  onGoogleFontsChange: (value: string) => void;
  guidelines: string;
  onGuidelinesChange: (value: string) => void;
  customCss: string;
  onCustomCssChange: (value: string) => void;
  stylesheets?: readonly string[];
  disabled: boolean;
}) {
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1.5 text-xs">
          <span className="font-medium text-muted-foreground">Sans Font (--font-sans)</span>
          <Input
            value={fontSans}
            onChange={(e) => onFontSansChange(e.target.value)}
            placeholder='"Inter", system-ui, sans-serif'
            disabled={disabled}
            className="font-mono text-xs"
          />
        </label>
        <label className="space-y-1.5 text-xs">
          <span className="font-medium text-muted-foreground">Mono Font (--font-mono)</span>
          <Input
            value={fontMono}
            onChange={(e) => onFontMonoChange(e.target.value)}
            placeholder='ui-monospace, "SF Mono", monospace'
            disabled={disabled}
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
          onChange={(e) => onGoogleFontsChange(e.target.value)}
          placeholder={"Plus Jakarta Sans:wght@400;600;700\nJetBrains Mono:wght@400;500"}
          rows={2}
          disabled={disabled}
          className="font-mono text-xs"
        />
      </label>

      <label className="block space-y-1.5 text-xs">
        <span className="font-medium text-muted-foreground">
          Agent Design Guidelines (Markdown returned by org_inspect)
        </span>
        <Textarea
          value={guidelines}
          onChange={(e) => onGuidelinesChange(e.target.value)}
          placeholder="e.g. Prefer crisp tables with tabular numerals, left sidebar navigation, and concise titles."
          rows={3}
          disabled={disabled}
          className="text-xs"
        />
      </label>

      <label className="block space-y-1.5 text-xs">
        <span className="font-medium text-muted-foreground">
          Custom CSS (optional, appended after Flamingo base styles)
        </span>
        <Textarea
          value={customCss}
          onChange={(e) => onCustomCssChange(e.target.value)}
          placeholder=".brand-pill { border: 1px solid var(--primary); }"
          rows={3}
          disabled={disabled}
          className="font-mono text-xs"
        />
      </label>

      {stylesheets && stylesheets.length > 0 && (
        <div className="rounded-lg border border-border/80 bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
          <div className="font-medium text-foreground">
            Preserved token stylesheets ({stylesheets.length})
          </div>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {stylesheets.map((sheet) => (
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
    </>
  );
}
