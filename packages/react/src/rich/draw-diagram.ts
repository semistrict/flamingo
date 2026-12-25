/** Draws what `<Diagram>` shows: a file of its own, as is Mermaid, loaded by the first page that has one. */
import mermaid from "mermaid";
import { readableOn } from "./readable-on.ts";
import type { ChartColors } from "./use-chart-colors.ts";

export interface Drawing {
  svg: string;
  /** In pixels, at the size its text is meant to have. */
  width: number;
}

/**
 * The drawing of `source`. Rejects with what is wrong in it. Its colors are the theme's by variables
 * that `ui.css` sets, except those given here, which Mermaid takes only as they are.
 */
export async function drawDiagram(id: string, source: string, { series, texts }: ChartColors): Promise<Drawing> {
  // Labels are measured as they are drawn: before the page's fonts load they would come out cut off.
  await document.fonts.ready;
  const labels = series.map((color) => readableOn(color, texts));
  const { svg, width } = await mermaid.render(id, source, {
    config: {
      theme: "base",
      securityLevel: "strict",
      fontFamily: getComputedStyle(document.body).fontFamily,
      themeVariables: {
        fontSize: "14px",
        cScale: series,
        cScaleInv: series,
        cScaleLabel: labels,
        git: series,
        gitInv: series,
        gitBranchLabel: labels,
        plotColorArray: series,
        seriesColorArray: series,
      },
    },
  });
  return { svg, width };
}
