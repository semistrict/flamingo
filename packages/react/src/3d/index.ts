/**
 * `flamingo/3d`: three.js in React, by way of React Three Fiber. three is large (some 200 KB), so
 * it is only in pages that import this.
 */
import type { ThreeElements } from "@react-three/fiber";
import * as THREE from "three";

export { THREE };
export { extend, useThree, type RootState, type ThreeElements, type ThreeEvent } from "@react-three/fiber";
export { Center } from "@react-three/drei/core/Center";
export { ContactShadows } from "@react-three/drei/core/ContactShadows";
export { Edges } from "@react-three/drei/core/Edges";
export { Grid } from "@react-three/drei/core/Grid";
export { Line } from "@react-three/drei/core/Line";
export { RoundedBox } from "@react-three/drei/core/RoundedBox";
export { Html, type HtmlProps } from "./html.tsx";
export { Model, type ModelProps } from "./model.tsx";
export { Scene, type SceneProps } from "./scene.tsx";
export type { ModelSource } from "./shared-model.ts";
export { useFrame } from "./stage.ts";
export { useThemeColor } from "./theme-color.ts";

declare module "react" {
  namespace JSX {
    // `<mesh>`, `<boxGeometry>` and all else that three has.
    interface IntrinsicElements extends ThreeElements {}
  }
}
