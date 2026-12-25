import { useFrame, useThree } from "@react-three/fiber";
import { useRef, type ReactNode } from "react";
import { Box3, MathUtils, PerspectiveCamera, Sphere, Vector3, type Group } from "three";

/** Around what it shows, as a part of its size. */
const MARGIN = 1.1;

/**
 * Moves the camera, in the direction it looks from, to where everything is in view: once there is
 * something, and again when `time` is another.
 */
export function Fit({ time, children }: { time: number; children: ReactNode }) {
  const content = useRef<Group>(null);
  const fitted = useRef(-1);
  const invalidate = useThree((state) => state.invalidate);

  // Not in an effect: what the page shows may come later than the scene, and each change draws a picture.
  useFrame(({ camera, controls, size }) => {
    if (fitted.current === time || !(camera instanceof PerspectiveCamera)) return;
    const { center, radius } = new Box3().setFromObject(content.current!).getBoundingSphere(new Sphere());
    if (radius <= 0) return;
    fitted.current = time;

    const target = (controls as { target?: Vector3 } | null)?.target;
    const direction = camera.position.clone().sub(target ?? new Vector3()).normalize();
    const height = MathUtils.degToRad(camera.fov) / 2;
    const narrower = Math.min(height, Math.atan(Math.tan(height) * (size.width / size.height)));
    const distance = (radius / Math.sin(narrower)) * MARGIN;
    camera.position.copy(center).addScaledVector(direction, distance);
    camera.near = distance / 100;
    camera.far = distance * 100;
    camera.updateProjectionMatrix();
    camera.lookAt(center);
    target?.copy(center);
    invalidate();
  }, -2);

  return <group ref={content}>{children}</group>;
}
