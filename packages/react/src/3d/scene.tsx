import { Canvas } from "@react-three/fiber";
import { Component, Suspense, useCallback, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { NeutralToneMapping } from "three";
import { reportToAuthor } from "../author-error.ts";
import { classNames } from "../class-names.ts";
import { Skeleton } from "../components/skeleton.tsx";
import { quietConsole } from "./console.ts";
import { Fit } from "./fit.tsx";
import { LabelLayer, Labels } from "./labels.tsx";
import { Lights } from "./lights.tsx";
import { Orbit } from "./orbit.ts";
import { StageContext } from "./stage.ts";

export interface SceneProps {
  /** What it shows, for people who do not see it. */
  "aria-label": string;
  /** Where one looks at it from: right, up and towards the viewer. With `fit`, only the direction counts. */
  camera?: readonly [x: number, y: number, z: number];
  /** Move the camera so that everything is in view, once it is there. */
  fit?: boolean;
  /** Let people turn it, with a finger or the mouse, and come closer, with two fingers or the wheel and ⌘ or Ctrl. */
  orbit?: boolean;
  /** Light as in a bright room. Set it to false to bring your own. */
  lights?: boolean;
  shadows?: boolean;
  /** What to show in a browser without 3D graphics. */
  fallback?: ReactNode;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}

/** A place for 3D things: `<Scene aria-label="A chair"><Model src={chair} /></Scene>`. Its height is 380 pixels, unless `style` has another. */
export function Scene({ camera = [4, 3, 5], fit = true, orbit = true, lights = true, shadows = false, fallback, className, style, children, ...labels }: SceneProps) {
  const label = labels["aria-label"];
  if (!label) reportToAuthor("A <Scene> needs an aria-label that says what it shows.");
  const [animations, setAnimations] = useState(0);
  const [fits, setFits] = useState(0);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<Error | null>(null);
  const stage = useMemo(
    () => ({
      animate() {
        setAnimations((count) => count + 1);
        return () => setAnimations((count) => count - 1);
      },
      fit: () => setFits((count) => count + 1),
      labels: new Labels(),
    }),
    [],
  );
  const onLoading = useCallback((now: boolean) => setLoading(now), []);

  return (
    <div role="figure" aria-label={label} aria-busy={loading || undefined} className={classNames("fl-scene", className)} style={style}>
      {canDraw() ? (
        <>
          <Canvas camera={{ position: [...camera], fov: 40 }} dpr={[1, 2]} frameloop={animations > 0 ? "always" : "demand"} shadows={shadows && "percentage"} gl={{ toneMapping: NeutralToneMapping }}>
            <StageContext value={stage}>
              {lights ? <Lights shadows={shadows} /> : null}
              {orbit ? <Orbit /> : null}
              <Guard onProblem={setProblem}>
                <Suspense fallback={<Loading onChange={onLoading} />}>{fit ? <Fit time={fits}>{children}</Fit> : children}</Suspense>
              </Guard>
            </StageContext>
          </Canvas>
          <LabelLayer labels={stage.labels} />
        </>
      ) : (
        <div className="fl-scene-note">{fallback ?? "This browser does not show 3D graphics."}</div>
      )}
      {loading ? <Skeleton className="fl-scene-loading" height="100%" /> : null}
      {problem ? (
        <div className="fl-scene-note" role="alert">
          {problem.message}
        </div>
      ) : null}
    </div>
  );
}

function Loading({ onChange }: { onChange(loading: boolean): void }) {
  useEffect(() => {
    onChange(true);
    return () => onChange(false);
  }, [onChange]);
  return null;
}

/** A model that cannot be shown is no reason for the page around it to go. */
class Guard extends Component<{ onProblem(problem: Error): void; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: Error) {
    this.props.onProblem(error);
  }

  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

let drawable: boolean | undefined;

function canDraw(): boolean {
  if (drawable === undefined) {
    drawable = Boolean(document.createElement("canvas").getContext("webgl2"));
    quietConsole();
  }
  return drawable;
}
