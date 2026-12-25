import { act, render } from "@testing-library/react";
import { StrictMode, type ComponentType } from "react";
import { MountedApp } from "../../src/app/mount.tsx";
import { fakeSite, type FakeSite } from "./fake-site.ts";

/** What `mount(App)` shows, connected to a fake site. */
export async function renderApp(App: ComponentType, { strict = false, fake = fakeSite() }: { strict?: boolean; fake?: FakeSite } = {}) {
  const app = <MountedApp app={App} connect={async () => fake.client} />;
  const view = await act(async () => render(strict ? <StrictMode>{app}</StrictMode> : app));
  return { ...view, fake };
}
