import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import { doNames } from "@flamingo/protocol";
import { isBouncerConfigured } from "@/bouncer.ts";
import { formatUserCode, parseUserCode } from "@/device-codes.ts";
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
  /** Where to sign in and come back, or `null` when this deployment has no browser sign-in. */
  signInUrl: string | null;
  viewer: { name: string; orgName: string; impersonating: boolean } | null;
}

export const getDeviceLoginState = createServerFn({ method: "GET" })
  .validator((input: { userCode: string }) => ({ userCode: String(input.userCode).slice(0, 32) }))
  .handler(async ({ data }): Promise<DeviceLoginPageState> => {
    const env = serverFnEnv();
    setResponseHeader("Cache-Control", "no-store");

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
      signInUrl: isBouncerConfigured(env) ? `/auth/login?return_to=${encodeURIComponent(returnTo)}` : null,
      viewer: session
        ? {
            name: session.name ?? session.username ?? session.userId,
            orgName: session.orgName ?? session.orgId,
            impersonating: Boolean(session.impersonating),
          }
        : null,
    };
  });
