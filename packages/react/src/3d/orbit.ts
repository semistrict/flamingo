import { useFrame, useThree } from "@react-three/fiber";
import { useEffect } from "react";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

/**
 * Turns the scene with a finger or the mouse. The page still scrolls: with a finger that moves up or
 * down, and with the wheel, which needs ⌘ or Ctrl to come closer, as on a map.
 */
export function Orbit() {
  const camera = useThree((state) => state.camera);
  const get = useThree((state) => state.get);
  const controls = Object.assign(new OrbitControls(camera), { enableDamping: true });

  useEffect(() => {
    const { gl: { domElement: canvas }, invalidate, set } = get();
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) event.stopImmediatePropagation();
    };
    const onChange = () => invalidate();
    canvas.addEventListener("wheel", onWheel, { capture: true });
    controls.connect(canvas);
    canvas.style.touchAction = "pan-y";
    controls.addEventListener("change", onChange);
    set({ controls });
    return () => {
      canvas.removeEventListener("wheel", onWheel, { capture: true });
      controls.removeEventListener("change", onChange);
      controls.dispose();
      set({ controls: null });
    };
  }, [controls, get]);

  useFrame(() => void controls.update(), -1);
  return null;
}
