import * as React from "react";

/** Never in the Worker, whose bundle then has none of it. */
const loadMermaid = import.meta.env.SSR ? null : () => import("mermaid");

/**
 * A ```mermaid block in the docs, drawn in the browser. Mermaid loads only on pages that have a
 * diagram, and never in the Worker. Until it draws (or if it fails), the
 * reader sees the diagram's source.
 */
export function MermaidDiagram({ source }: { source: string }) {
  const id = `mermaid-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const host = React.useRef<HTMLDivElement>(null);
  const [state, setState] = React.useState<"loading" | "drawn" | { error: string }>("loading");

  React.useEffect(() => {
    if (!loadMermaid) return;
    let cancelled = false;
    void (async () => {
      const { default: mermaid } = await loadMermaid();
      // Labels are measured as they're drawn: drawn before the page's fonts load, they're sized
      // for a fallback font and come out cut off.
      await document.fonts.ready;
      mermaid.initialize({ startOnLoad: false, securityLevel: "strict", ...themeConfig() });
      const { svg } = await mermaid.render(id, source);
      const el = host.current;
      if (cancelled || !el) return;
      el.innerHTML = svg;
      // Draw at its own size, never shrunk to fit (its text would shrink too): a diagram wider
      // than the column scrolls.
      const drawing = el.querySelector("svg");
      const natural = drawing ? Number.parseFloat(drawing.style.maxWidth) : Number.NaN;
      if (drawing && Number.isFinite(natural)) {
        drawing.setAttribute("width", String(natural));
        drawing.style.maxWidth = "none";
      }
      setState("drawn");
    })().catch((err: unknown) => {
      if (!cancelled) setState({ error: err instanceof Error ? err.message : String(err) });
    });
    return () => {
      cancelled = true;
    };
  }, [id, source]);

  return (
    <figure className="my-6 overflow-x-auto rounded-xl border border-border bg-card/60 p-4">
      <div ref={host} role="img" aria-label="Diagram" hidden={state !== "drawn"} className="w-max min-w-full [&_svg]:mx-auto" />
      {state !== "drawn" && (
        <pre className="font-mono text-[13px] leading-relaxed text-muted-foreground">
          {typeof state === "object" ? `Diagram failed to draw: ${state.error}\n\n${source}` : source}
        </pre>
      )}
    </figure>
  );
}

/** Mermaid's theme, from the page's own colors and font. */
function themeConfig() {
  const css = getComputedStyle(document.documentElement);
  const color = (name: string) => toHex(css.getPropertyValue(name).trim());
  const fontFamily = getComputedStyle(document.body).fontFamily;
  return {
    theme: "base" as const,
    fontFamily,
    // SVG text rather than HTML in foreignObjects, which the page's own CSS can clip.
    htmlLabels: false,
    // Wrap labels only past this width, so short ones stay on one line.
    flowchart: { wrappingWidth: 280 },
    themeVariables: {
      darkMode: css.getPropertyValue("color-scheme").includes("dark"),
      fontFamily,
      fontSize: "15px",
      background: color("--background"),
      mainBkg: color("--card"),
      primaryColor: color("--card"),
      primaryTextColor: color("--foreground"),
      primaryBorderColor: color("--border"),
      nodeBorder: color("--muted-foreground"),
      secondaryColor: color("--secondary"),
      tertiaryColor: color("--muted"),
      textColor: color("--foreground"),
      titleColor: color("--foreground"),
      lineColor: color("--muted-foreground"),
      clusterBkg: color("--muted"),
      clusterBorder: color("--border"),
      edgeLabelBackground: color("--background"),
    },
  };
}

let paint: CanvasRenderingContext2D | null = null;

/** Any CSS color as `#rrggbb`: Mermaid's color math understands hex and rgb(), not oklch(). */
function toHex(value: string): string {
  paint ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!paint || !value) return value;
  paint.clearRect(0, 0, 1, 1);
  paint.fillStyle = value;
  paint.fillRect(0, 0, 1, 1);
  const [r, g, b] = paint.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((n) => (n ?? 0).toString(16).padStart(2, "0")).join("")}`;
}
