/** `flamingo/3d`: a scene of its own shapes, and a model from a file. */
import { useEffect, useRef, useState } from "react";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Page, Stack } from "../src/index.ts";
import { Edges, Html, Model, Scene, THREE, useFrame, useThemeColor } from "../src/3d/index.ts";

const FLOORS = [
  { name: "Lobby", people: 12 },
  { name: "Support", people: 31 },
  { name: "Engineering", people: 48 },
  { name: "Roof", people: 3 },
];

export function ThreeD() {
  return (
    <Page>
      <title>flamingo/3d</title>
      <div className="fl-grid">
        <Card>
          <CardHeader>
            <CardTitle>Shapes</CardTitle>
          </CardHeader>
          <CardContent>
            <Building />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>A model</CardTitle>
          </CardHeader>
          <CardContent>
            <Turning />
          </CardContent>
        </Card>
      </div>
      {/* To scroll past them. */}
      <div style={{ height: "100vh" }} />
    </Page>
  );
}

function Building() {
  const [chosen, setChosen] = useState("Engineering");
  const [plain, marked] = [useThemeColor("--chart-2"), useThemeColor("--chart-1")];
  return (
    <>
      <Scene aria-label="Our building, floor by floor" shadows>
        {FLOORS.map(({ name, people }, floor) => (
          <mesh key={name} position-y={floor * 0.7} scale={[1 + people / 30, 0.6, 1.6]} castShadow receiveShadow onClick={() => setChosen(name)}>
            <boxGeometry />
            <meshStandardMaterial color={name === chosen ? marked : plain} roughness={0.5} />
            <Edges color="black" />
            {name === chosen ? <Html center position={[0, 0, 0.6]}><Badge variant="secondary">{name}: {people}</Badge></Html> : null}
          </mesh>
        ))}
      </Scene>
      <output data-testid="floor">{chosen}</output>
    </>
  );
}

function Turning() {
  const [file, setFile] = useState<Blob>();
  const [turns, setTurns] = useState(false);
  const group = useRef<THREE.Group>(null);
  useEffect(() => void knotFile().then(setFile), []);
  return (
    <Stack>
      <Scene aria-label="A knot">
        {turns ? <Turn groupRef={group} /> : null}
        <group ref={group}>{file ? <Model src={file} /> : null}</group>
      </Scene>
      <Button variant="outline" onClick={() => setTurns(!turns)}>{turns ? "Stop" : "Turn"}</Button>
    </Stack>
  );
}

function Turn({ groupRef }: { groupRef: { current: THREE.Group | null } }) {
  useFrame((_state, seconds) => {
    if (groupRef.current) groupRef.current.rotation.y += seconds / 2;
  });
  return null;
}

/** What Blender would export: a knot of metal, with a picture on it. */
async function knotFile(): Promise<Blob> {
  const picture = Object.assign(document.createElement("canvas"), { width: 64, height: 64 });
  const paint = picture.getContext("2d")!;
  paint.fillStyle = "#f5b301";
  paint.fillRect(0, 0, 64, 64);
  paint.fillStyle = "#1d4ed8";
  for (let stripe = 0; stripe < 64; stripe += 16) paint.fillRect(stripe, 0, 8, 64);
  const map = new THREE.CanvasTexture(picture);
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(12, 1);
  const knot = new THREE.Mesh(new THREE.TorusKnotGeometry(1, 0.32, 160, 24), new THREE.MeshStandardMaterial({ map, metalness: 0.4, roughness: 0.3 }));
  return new Blob([(await new GLTFExporter().parseAsync(knot, { binary: true })) as ArrayBuffer]);
}
