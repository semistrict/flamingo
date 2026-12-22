import { createFileRoute } from "@tanstack/react-router";
import { DeviceApproval } from "@/components/device-login/device-approval.tsx";
import { DeviceCodeForm } from "@/components/device-login/device-code-form.tsx";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { getDeviceLoginState } from "@/server/device-login-fns.ts";

/** Where `flamingo login --device` sends people: `/device`, or `/device?user_code=BCDF-GHJK`. */
export const Route = createFileRoute("/device")({
  validateSearch: (search: Record<string, unknown>): { user_code?: string } =>
    typeof search.user_code === "string" ? { user_code: search.user_code } : {},
  loaderDeps: ({ search }) => ({ userCode: search.user_code ?? "" }),
  loader: ({ deps }) => getDeviceLoginState({ data: deps }),
  head: () => ({ meta: [{ title: "Sign in a device — Flamingo" }] }),
  component: DevicePage,
});

function DevicePage() {
  const { request, typedCode, signInUrl, viewer } = Route.useLoaderData();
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
          {request ? (
            <DeviceApproval request={request} signInUrl={signInUrl} viewer={viewer} />
          ) : (
            <DeviceCodeForm typedCode={typedCode} />
          )}
        </CardContent>
      </Card>
    </main>
  );
}
