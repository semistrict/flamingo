import { useLayoutEffect, useRef, useState } from "react";
import { Badge } from "flamingo/react";
import { Html, Scene, THREE, useFrame, useThemeColor, type ThreeEvent } from "flamingo/3d";
import { LAND, pointAt } from "@/lib/land";
import { STRENGTHS, strengthOf, type Place, type Quake } from "@/lib/earthquakes";

/** How far away one looks at the globe from. Its radius is 1. */
const DISTANCE = 3.3;
const UP = new THREE.Vector3(0, 1, 0);

interface GlobeProps {
  quakes: Quake[];
  chosen: Quake | null;
  onChoose: (quake: Quake) => void;
}

/** The earthquakes on a globe. Its front is the one that is chosen. */
export default function Globe({ quakes, chosen, onChoose }: GlobeProps) {
  const sea = useThemeColor("--muted");
  const land = useThemeColor("--muted-foreground");
  const mark = useThemeColor("--foreground");
  return (
    <Scene aria-label={`${quakes.length} earthquakes on a globe`} fit={false} camera={[0, 1, 3.1]} className="h-[min(400px,88vw)]">
      <mesh>
        <sphereGeometry args={[0.99, 64, 48]} />
        <meshStandardMaterial color={sea} roughness={1} />
      </mesh>
      <Dots places={LAND} color={land} />
      {STRENGTHS.map((strength) => (
        <Needles key={strength.name} quakes={quakes.filter((quake) => strengthOf(quake) === strength)} color={strength.color} onChoose={onChoose} />
      ))}
      {chosen && (
        <group position={pointAt(chosen, 1 + lengthOf(chosen))}>
          <mesh>
            <sphereGeometry args={[0.022, 16, 12]} />
            <meshStandardMaterial color={mark} />
          </mesh>
          <Html position={[0, 0.09, 0]} center>
            <Badge variant="secondary">
              {chosen.magnitude.toFixed(1)} · {chosen.place}
            </Badge>
          </Html>
        </group>
      )}
      {chosen && <Turn key={chosen.id} to={chosen} />}
    </Scene>
  );
}

const lengthOf = ({ magnitude }: Quake) => 0.02 * 1.75 ** (magnitude - 2.5);

/** Many of the same thing, in one go: each `place` is a matrix. */
function useInstances(places: THREE.Matrix4[]) {
  const ref = useRef<THREE.InstancedMesh>(null);
  useLayoutEffect(() => {
    const mesh = ref.current!;
    places.forEach((place, index) => mesh.setMatrixAt(index, place));
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
  }, [places]);
  return ref;
}

/** Something at a place on the globe that points away from its center. */
function placed(place: Place, radius: number, length = 1) {
  const at = new THREE.Vector3(...pointAt(place, radius));
  const turned = new THREE.Quaternion().setFromUnitVectors(UP, at.clone().normalize());
  return new THREE.Matrix4().compose(at, turned, new THREE.Vector3(1, length, 1));
}

function Dots({ places, color }: { places: Place[]; color: string }) {
  const matrices = places.map((place) => placed(place, 0.992));
  const ref = useInstances(matrices);
  return (
    <instancedMesh ref={ref} args={[undefined, undefined, matrices.length]}>
      <cylinderGeometry args={[0.009, 0.009, 0.004, 6]} />
      <meshBasicMaterial color={color} />
    </instancedMesh>
  );
}

function Needles({ quakes, color, onChoose }: Pick<GlobeProps, "quakes" | "onChoose"> & { color: `--${string}` }) {
  const matrices = quakes.map((quake) => placed(quake, 1 + lengthOf(quake) / 2, lengthOf(quake)));
  const ref = useInstances(matrices);
  const choose = (event: ThreeEvent<MouseEvent>) => {
    event.stopPropagation();
    onChoose(quakes[event.instanceId!]!);
  };
  // A mesh has room for as many as it was made with, so another number of them is another mesh.
  return (
    <instancedMesh key={matrices.length} ref={ref} args={[undefined, undefined, matrices.length]} onClick={choose}>
      <cylinderGeometry args={[0.009, 0.009, 1, 8]} />
      <meshStandardMaterial color={useThemeColor(color)} />
    </instancedMesh>
  );
}

/** Brings a place to the front, once: after that, people turn the globe themselves. */
function Turn({ to }: { to: Place }) {
  const [there, setThere] = useState(false);
  return there ? null : <Turning to={to} onThere={() => setThere(true)} />;
}

function Turning({ to, onThere }: { to: Place; onThere: () => void }) {
  const goal = new THREE.Vector3(...pointAt(to, 1)).add(new THREE.Vector3(0, 0.15, 0)).setLength(DISTANCE);
  // While this is here, every frame is drawn.
  useFrame(({ camera }, seconds) => {
    camera.position.lerp(goal, 1 - Math.exp(-6 * seconds)).setLength(DISTANCE);
    if (camera.position.distanceTo(goal) < 0.01) onThere();
  });
  return null;
}
