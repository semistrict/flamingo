import type { ThreeElements } from "@react-three/fiber";
import { use, useContext, useLayoutEffect, useMemo } from "react";
import { clone } from "three/addons/utils/SkeletonUtils.js";
import { useSite } from "../hooks/use-site.ts";
import { sharedModel, type ModelSource } from "./shared-model.ts";
import { StageContext } from "./stage.ts";

export type ModelProps = Omit<ThreeElements["group"], "children"> & {
  /** A `.glb` file: one of the site (`import chair from "./chair.glb"`), an asset (`record.data.model`), or what someone chose in a file field. */
  src: ModelSource;
};

/** A model made elsewhere, such as in Blender, inside a `<Scene>`. */
export function Model({ src, ...props }: ModelProps) {
  const { site } = useSite();
  const model = use(sharedModel(site, src));
  // A thing is in one place of a scene only. What it is made of is the same for all copies.
  const copy = useMemo(() => clone(model), [model]);
  const stage = useContext(StageContext);
  useLayoutEffect(() => stage?.fit(), [stage, copy]);
  return (
    <group {...props}>
      <primitive object={copy} dispose={null} />
    </group>
  );
}
