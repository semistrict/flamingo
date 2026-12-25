import { useFrame, useThree, type ThreeElements } from "@react-three/fiber";
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { Vector3, type Group } from "three";
import { StageContext } from "./stage.ts";

export interface HtmlProps {
  /** Where it stands, seen from what it is in. */
  position?: ThreeElements["group"]["position"];
  /** Put its middle there, and not its top left corner. */
  center?: boolean;
  children?: ReactNode;
}

/** A piece of the page at a place in the scene, such as a name: `<mesh><Html center position={[0, 1, 0]}>Lobby</Html></mesh>`. */
export function Html({ position, center = false, children }: HtmlProps) {
  const id = useId();
  const labels = useContext(StageContext)?.labels;
  const invalidate = useThree((state) => state.invalidate);
  const anchor = useRef<Group>(null);
  const element = useRef<HTMLElement>(null);
  const place = useCallback(
    (placed: HTMLElement | null) => {
      element.current = placed;
      invalidate();
    },
    [invalidate],
  );

  useLayoutEffect(() => labels?.show({ id, content: children, place }), [labels, id, children, place]);
  useLayoutEffect(() => () => labels?.remove(id), [labels, id]);
  useEffect(() => invalidate(), [center, invalidate]);

  useFrame(({ camera, size }) => {
    if (!element.current || !anchor.current) return;
    camera.updateMatrixWorld();
    const { x, y, z } = anchor.current.getWorldPosition(new Vector3()).project(camera);
    const { style } = element.current;
    // Beyond 1 it is too far away, or behind the camera.
    style.visibility = z < 1 ? "visible" : "hidden";
    style.transform = `translate(${((x + 1) / 2) * size.width}px, ${((1 - y) / 2) * size.height}px)${center ? " translate(-50%, -50%)" : ""}`;
    style.zIndex = String(Math.round((1 - z) * 1e6));
  });

  return <group ref={anchor} position={position} />;
}
