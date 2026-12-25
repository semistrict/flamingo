/** The gallery as a page: `MountedApp`, which `mount()` renders, with a site made up in the browser. */
import { createRoot } from "react-dom/client";
import { MountedApp } from "../src/app/mount.tsx";
import { fakeSite } from "../test/support/fake-site.ts";
import { ThreeD } from "./3d.tsx";
import { App } from "./app.tsx";

const fake = fakeSite();
fake.queries.onOpen = (query) => setTimeout(() => query.answer("Paint the fence", "Order more paint before the weekend"), 100);
createRoot(document.getElementById("root")!).render(<MountedApp app={document.documentElement.dataset.page === "3d" ? ThreeD : App} connect={async () => fake.client} />);
