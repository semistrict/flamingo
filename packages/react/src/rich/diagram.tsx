import { useEffect, useId, useState, type ComponentProps, type CSSProperties, type ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { dedent } from "./code-source.ts";
import type { Drawing } from "./draw-diagram.ts";
import { lazyModule } from "./lazy-module.ts";
import { textOf } from "./text-of.ts";
import { useChartColors } from "./use-chart-colors.ts";

export interface DiagramProps extends Omit<ComponentProps<"figure">, "children"> {
  /** The diagram in Mermaid's language, as one string: ``<Diagram>{`flowchart LR; a --> b`}</Diagram>``. */
  children?: ReactNode;
}

const useArtist = lazyModule(() => import("./draw-diagram.ts"));

/** A flowchart, sequence, state or other diagram, drawn from text in the theme's colors. */
export function Diagram({ className, children, ...props }: DiagramProps) {
  const source = dedent(textOf("Diagram", children));
  const id = `diagram-${useId().replace(/\W/g, "")}`;
  const colors = useChartColors();
  const artist = useArtist();
  // The last good drawing stays until the next is there, so that a source that changes does not flicker.
  const [drawing, setDrawing] = useState<Drawing | null>(null);
  const [failure, setFailure] = useState<{ source: string; message: string } | null>(null);

  useEffect(() => {
    if (!artist) return;
    let current = true;
    artist.drawDiagram(id, source, colors).then(
      (next) => {
        if (current) setDrawing(next);
      },
      (error: unknown) => {
        if (current) setFailure({ source, message: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => {
      current = false;
    };
  }, [artist, id, source, colors]);

  const failed = failure?.source === source;
  return (
    <figure {...props} className={classNames("fl-diagram", className)}>
      {drawing && !failed ? (
        <div className="fl-diagram-drawing" style={{ "--fl-diagram-width": `${drawing.width}px` } as CSSProperties} dangerouslySetInnerHTML={{ __html: drawing.svg }} />
      ) : (
        <pre className="fl-diagram-source">{source}</pre>
      )}
      {failed ? (
        <figcaption className="fl-diagram-error" role="alert">
          This diagram could not be drawn. {failure.message}
        </figcaption>
      ) : null}
    </figure>
  );
}
