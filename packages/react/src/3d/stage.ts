import { useFrame as useFiberFrame, type RenderCallback } from "@react-three/fiber";
import { createContext, useContext, useEffect } from "react";
import type { Labels } from "./labels.tsx";

/** What the things in a scene ask of it. */
export interface Stage {
  /** Have it drawn all the time, and not only when something changes, until the returned function is called. */
  animate(): () => void;
  /** Move the camera so that all of it is in view, once more. */
  fit(): void;
  readonly labels: Labels;
}

export const StageContext = createContext<Stage | null>(null);

/** Runs before each picture, for things that move: `useFrame((state, seconds) => { ref.current.rotation.y += seconds; })`. */
export function useFrame(callback: RenderCallback, priority?: number): void {
  const stage = useContext(StageContext);
  useEffect(() => stage?.animate(), [stage]);
  useFiberFrame(callback, priority);
}
