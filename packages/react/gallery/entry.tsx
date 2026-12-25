/** The gallery as a page: `MountedApp`, which `mount()` renders, with a site made up in the browser. */
import type { ComponentType } from "react";
import { createRoot } from "react-dom/client";
import type { PresenceRoomState } from "@flamingo/client";
import { MountedApp } from "../src/app/mount.tsx";
import { fakeSite } from "../test/support/fake-site.ts";
import { ThreeD } from "./3d.tsx";
import { App } from "./app.tsx";
import { WithSidebar } from "./sidebar.tsx";

const PAGES: Record<string, ComponentType> = { "3d": ThreeD, sidebar: WithSidebar };

const fake = fakeSite();
fake.setPeople(async () => [
  { id: "usr_1", name: "Ada" },
  { id: "usr_2", name: "Ben Okri" },
  { id: "usr_3", name: "Someone whose name is so long that it does not fit beside anything" },
]);
fake.setApi({ id: "calendar", name: "Google Calendar", grantState: "needs_connect" });
fake.onRoom = (room) => setTimeout(() => room.set({ status: "connected", others: ["Ben Okri", "Cy", "Dee", "Eve", "Finn"].map((name, index) => ({ peerId: `peer_${index}`, uid: `usr_${index + 2}`, name, agent: index === 1 ? { id: "agt_1", name: "Coder" } : null, state: {} }) as unknown as PresenceRoomState["others"][number]) }), 50);
fake.queries.onOpen = (query) => setTimeout(() => query.answer("Paint the fence", "Order more paint before the weekend"), 100);
createRoot(document.getElementById("root")!).render(<MountedApp app={PAGES[document.documentElement.dataset.page ?? ""] ?? App} connect={async () => fake.client} />);
