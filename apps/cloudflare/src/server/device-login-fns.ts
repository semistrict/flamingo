import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { approvalPageHeaders } from "./approval-page.server.ts";
import { serverFnEnv } from "./env.server.ts";
import { readServerFnSession } from "./session.server.ts";

export interface DeviceLoginPageState {
  /** Where to sign in to this site, however it does that, and come back. */
  signInUrl: string;
  viewer: { name: string; orgName: string; impersonating: boolean } | null;
}

export const getDeviceLoginState = createServerFn({ method: "GET" }).handler(
  async (): Promise<DeviceLoginPageState> => {
    approvalPageHeaders();
    const session = await readServerFnSession(getRequest(), serverFnEnv(), true);
    return {
      signInUrl: `/auth/login?return_to=${encodeURIComponent("/device")}`,
      viewer: session
        ? {
            name: session.name ?? session.username ?? session.userId,
            orgName: session.orgName ?? session.orgId,
            impersonating: Boolean(session.impersonating),
          }
        : null,
    };
  },
);
