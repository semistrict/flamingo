import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { doNames } from "@flamingo/protocol";
import { formatUserCode, parseUserCode } from "@/device-codes.ts";
import { approvalPageHeaders } from "./approval-page.server.ts";
import { serverFnEnv } from "./env.server.ts";
import { readServerFnSession } from "./session.server.ts";

export interface DeviceLoginRequest {
  userCode: string;
  deviceName: string;
  scopes: string[];
}

export interface DeviceLoginPageState {
  /** The code as given, to correct when no login is waiting under it. */
  typedCode: string;
  /** The login waiting for approval, or `null` without a (valid) code. */
  request: DeviceLoginRequest | null;
  /** Where to sign in to this site, however it does that, and come back. */
  signInUrl: string;
  viewer: { name: string; orgName: string; impersonating: boolean } | null;
}

export const getDeviceLoginState = createServerFn({ method: "GET" })
  .validator((input: { userCode: string }) => ({ userCode: String(input.userCode).slice(0, 32) }))
  .handler(async ({ data }): Promise<DeviceLoginPageState> => {
    const env = serverFnEnv();
    approvalPageHeaders();

    const userCode = parseUserCode(data.userCode);
    const [session, pending] = await Promise.all([
      readServerFnSession(getRequest(), env),
      userCode ? env.USER_DO.getByName(doNames.deviceCode(userCode)).pendingDeviceCode() : null,
    ]);
    const returnTo = userCode ? `/device?user_code=${formatUserCode(userCode)}` : "/device";
    return {
      typedCode: userCode ? formatUserCode(userCode) : data.userCode,
      request:
        userCode && pending
          ? { userCode: formatUserCode(userCode), deviceName: pending.deviceName, scopes: pending.scopes }
          : null,
      signInUrl: `/auth/login?return_to=${encodeURIComponent(returnTo)}`,
      viewer: session
        ? {
            name: session.name ?? session.username ?? session.userId,
            orgName: session.orgName ?? session.orgId,
            impersonating: Boolean(session.impersonating),
          }
        : null,
    };
  });
