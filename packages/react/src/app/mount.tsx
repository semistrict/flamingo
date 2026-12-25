import { Suspense, use, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { createSiteClient, type FlamingoClient, type FlamingoSite } from "@flamingo/client";
import { authorError } from "../author-error.ts";
import { ConfirmHost } from "../components/confirm.tsx";
import { Empty } from "../components/empty.tsx";
import { ToastHost } from "../components/toast.tsx";
import { connecting, ConnectionContext, type SiteConnection } from "./connection.ts";
import { ErrorBoundary } from "./error-boundary.tsx";
import { followLinks } from "./links.ts";
import type { Retryable } from "./retryable.ts";

/**
 * Show `App`, connected to the site: `import App from "./app.jsx"; mount(App);`. Hooks work in it and
 * below it. Until the site is connected, and while a component waits, it says so; an error the app
 * does not handle is shown with a way to try again.
 */
export function mount(App: ComponentType): void {
  if (typeof App !== "function" && !(App && typeof App === "object" && "$$typeof" in App)) {
    throw authorError("mount() takes your app's component. Does app.jsx export one: export default function App() { … }?");
  }
  createRoot(rootElement()).render(<MountedApp app={App} connect={createSiteClient} />);
}

function rootElement(): HTMLElement {
  const existing = document.getElementById("root");
  if (existing) return existing;
  const root = document.createElement("div");
  root.id = "root";
  return document.body.appendChild(root);
}

interface MountedAppProps {
  app: ComponentType;
  connect(): Promise<{ db: FlamingoClient; site: FlamingoSite }>;
}

/** All that `mount()` renders. Apart from it so that tests can bring a client of their own. */
export function MountedApp({ app: App, connect }: MountedAppProps) {
  const [connection] = useState(() => connecting(connect));
  return (
    <>
      <ErrorBoundary onError={connection.mend} onRetry={connection.retry}>
        <Suspense fallback={<Waiting />}>
          <Connected to={connection}>
            <App />
          </Connected>
        </Suspense>
      </ErrorBoundary>
      <ToastHost />
      <ConfirmHost />
    </>
  );
}

function Connected({ to, children }: { to: Retryable<SiteConnection>; children: ReactNode }) {
  const connection = use(to.get());
  useEffect(() => followLinks(connection.client.site), [connection]);
  return <ConnectionContext value={connection}>{children}</ConnectionContext>;
}

function Waiting() {
  return (
    <Empty className="fl-app-message fl-app-waiting" role="status">
      Connecting to Flamingo…
    </Empty>
  );
}
