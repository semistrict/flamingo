import { generateSecret } from "@flamingo/protocol";

/**
 * The two codes of a device login. The user code is what a person compares or types; it also names
 * the Durable Object holding the request, so finding a request needs no registry. The device code
 * (`flgd_<userCode>_<secret>`) stays with the client and is the only one that can be redeemed.
 */

/** Consonants only (RFC 8628 §6.1): no look-alikes with digits, and no accidental words. */
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const USER_CODE_LENGTH = 8;
const USER_CODE_RE = new RegExp(`^[${USER_CODE_ALPHABET}]{${USER_CODE_LENGTH}}$`);
const DEVICE_CODE_RE = new RegExp(`^flgd_([${USER_CODE_ALPHABET}]{${USER_CODE_LENGTH}})_([a-f0-9]{64})$`);

export function generateUserCode(): string {
  // Drop bytes past the last whole multiple of the alphabet, so every letter is equally likely.
  const limit = 256 - (256 % USER_CODE_ALPHABET.length);
  let code = "";
  while (code.length < USER_CODE_LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(USER_CODE_LENGTH))) {
      if (byte < limit && code.length < USER_CODE_LENGTH) code += USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length]!;
    }
  }
  return code;
}

/** `BCDFGHJK` as people read it: `BCDF-GHJK`. */
export function formatUserCode(userCode: string): string {
  return `${userCode.slice(0, 4)}-${userCode.slice(4)}`;
}

/** The user code a person typed, in any case and with any separators, or `null`. */
export function parseUserCode(typed: string): string | null {
  const code = typed.toUpperCase().replace(/[\s-]/g, "");
  return USER_CODE_RE.test(code) ? code : null;
}

export function createDeviceCode(userCode: string): { deviceCode: string; secret: string } {
  const secret = generateSecret(32);
  return { deviceCode: `flgd_${userCode}_${secret}`, secret };
}

export function parseDeviceCode(deviceCode: string): { userCode: string; secret: string } | null {
  const match = DEVICE_CODE_RE.exec(deviceCode);
  return match ? { userCode: match[1]!, secret: match[2]! } : null;
}
