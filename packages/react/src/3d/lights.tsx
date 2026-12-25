import { useThree } from "@react-three/fiber";
import { useEffect } from "react";
import { PMREMGenerator } from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

/** A bright room, which metal and glass have something to mirror in, and a lamp for the shadows. */
export function Lights({ shadows }: { shadows: boolean }) {
  const get = useThree((state) => state.get);
  useEffect(() => {
    const { gl, scene, invalidate } = get();
    const generator = new PMREMGenerator(gl);
    const room = generator.fromScene(new RoomEnvironment(), 0.04);
    scene.environment = room.texture;
    scene.environmentIntensity = 0.7;
    invalidate();
    return () => {
      scene.environment = null;
      room.dispose();
      generator.dispose();
    };
  }, [get]);
  return <directionalLight position={[4, 8, 5]} intensity={1.6} castShadow={shadows} shadow-mapSize={[1024, 1024]} />;
}
