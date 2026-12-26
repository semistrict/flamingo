import type { ReactNode } from "react";
import {
  createRootRoute,
  HeadContent,
  Link,
  Outlet,
  Scripts,
  useMatches,
} from "@tanstack/react-router";
import appCss from "@/styles.css?url";
import { APPEARANCE_INIT_SCRIPT } from "@/components/appearance-toggle";
import { ToastProvider } from "@/components/ui/toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

declare module "@tanstack/react-router" {
  interface StaticDataRouteOption {
    /** Shown in a frame of another Flamingo page, which has everything around it already. */
    framed?: boolean;
  }
}

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
      { name: "theme-color", content: "#0d0f18" },
      { title: "Flamingo — Agent-Native Backend-as-a-Service" },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "icon", href: "/favicon-192x192.png?v=2", sizes: "192x192", type: "image/png" },
      { rel: "icon", href: "/favicon-32x32.png?v=2", sizes: "32x32", type: "image/png" },
      { rel: "icon", href: "/favicon.ico?v=2", sizes: "any" },
      { rel: "apple-touch-icon", href: "/apple-touch-icon.png?v=2" },
    ],
  }),
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
});

function RootComponent() {
  const framed = useMatches({ select: (matches) => matches.some((match) => match.staticData.framed) });
  return (
    <RootDocument framed={framed}>
      <TooltipProvider>
        <ToastProvider>
          <div className="flex min-h-screen flex-col">
            <div className="flex-1">
              <Outlet />
            </div>
            {!framed && <RootFooter />}
          </div>
        </ToastProvider>
      </TooltipProvider>
    </RootDocument>
  );
}

function RootFooter() {
  return (
    <footer className="border-t border-border/70 bg-background/80">
      <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-4 text-xs text-muted-foreground sm:px-5">
        <span>Flamingo — A shared backend for apps and agents</span>
        <div className="flex items-center gap-4">
          <Link to="/docs" className="transition-colors hover:text-foreground">
            Docs
          </Link>
          <Link to="/privacy" className="transition-colors hover:text-foreground">
            Privacy Policy
          </Link>
        </div>
      </div>
    </footer>
  );
}

function RootDocument({ framed, children }: Readonly<{ framed: boolean; children: ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
        <script dangerouslySetInnerHTML={{ __html: APPEARANCE_INIT_SCRIPT }} />
      </head>
      <body data-framed={framed || undefined} className="min-h-screen text-foreground antialiased">
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function NotFoundComponent() {
  return (
    <main className="mx-auto flex min-h-screen max-w-lg items-center justify-center px-5">
      <Card className="w-full">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <span>🦩</span> Page not found
          </CardTitle>
          <CardDescription>
            The route you requested does not exist on this Flamingo instance.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex items-center gap-2">
          <Button render={<Link to="/console" />}>Back to Console</Button>
          <Button variant="outline" render={<Link to="/docs" />}>
            Browse Docs
          </Button>
        </CardContent>
      </Card>
    </main>
  );
}
