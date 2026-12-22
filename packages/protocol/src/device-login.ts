/**
 * Device login (RFC 8628): the client shows a code, the user approves it in a browser on any
 * machine, and the client polls for its tokens. Flamingo issues the codes and tokens itself.
 */

/** The client id of the Flamingo CLI, a first-party public client of Flamingo's own OAuth endpoints. */
export const FLAMINGO_CLI_CLIENT_ID = "flamingo-cli";

export const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

/** Longest device name a client may show on the approval page. */
export const MAX_DEVICE_NAME_LENGTH = 80;

/**
 * OAuth error codes of device login, carried as `details.oauthError` in the canonical error envelope
 * (`authorization_pending` and `slow_down` mean: keep polling).
 */
export type DeviceLoginOAuthError =
  | "authorization_pending"
  | "slow_down"
  | "access_denied"
  | "expired_token"
  | "invalid_grant";

/** The response of `POST /oauth/device_authorization`. */
export interface DeviceAuthorizationResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

/** The response of `POST /oauth/token` for a device login: its first tokens, and every refresh. */
export interface DeviceLoginTokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
  refresh_token: string;
}
