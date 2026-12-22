import { createFileRoute } from "@tanstack/react-router";
import { DeviceApproval } from "@/components/device-login/device-approval.tsx";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { getDeviceLoginState } from "@/server/device-login-fns.ts";

/** Where `flamingo login --device` sends people to type its code. */
export const Route = createFileRoute("/device")({
  loader: () => getDeviceLoginState(),
  head: () => ({ meta: [{ title: "Sign in a device — Flamingo" }] }),
  component: DevicePage,
});

function DevicePage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-md items-center justify-center px-5 py-12">
      <Card className="w-full">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <span aria-hidden="true">🦩</span>
            <span>Sign in a device</span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <DeviceApproval {...Route.useLoaderData()} />
        </CardContent>
      </Card>
    </main>
  );
}
