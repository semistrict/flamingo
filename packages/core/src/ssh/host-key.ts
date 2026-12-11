import { fromBase64Url, toBase64, utf8Bytes } from "../encoding.ts";
import { SshBufferWriter } from "./wire.ts";

/**
 * RFC 8410 DER PKCS#8 prefix for a 32-byte Ed25519 private key seed:
 * SEQUENCE { INTEGER 0, SEQUENCE { OID 1.3.101.112 }, OCTET STRING { OCTET STRING <32 bytes> } }.
 */
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

export interface SshHostKey {
  /** Private Ed25519 WebCrypto signing key. */
  privateKey: CryptoKey;
  /** Raw 32-byte Ed25519 public key. */
  publicKeyRaw: Uint8Array<ArrayBuffer>;
  /** SSH wire-encoded host key blob (`string "ssh-ed25519" || string pubkey32`). */
  publicKeyBlob: Uint8Array<ArrayBuffer>;
  /** OpenSSH known_hosts / authorized_keys format (`ssh-ed25519 AAAA...`). */
  authorizedKey: string;
  /** SHA-256 fingerprint (`SHA256:...`). */
  fingerprint: string;
}

const hostKeyCache = new Map<string, Promise<SshHostKey>>();

/**
 * Deterministically derive an Ed25519 SSH host key from a deployment secret (`SESSION_SECRET`).
 * Every isolate serving the same deployment presents the exact same host key fingerprint, so
 * MCP-emitted `rsync`/`scp` commands can pin it with `KnownHostsCommand` for MITM protection.
 */
export function deriveSshHostKey(secret: string): Promise<SshHostKey> {
  let cached = hostKeyCache.get(secret);
  if (!cached) {
    cached = deriveSshHostKeyUncached(secret);
    hostKeyCache.set(secret, cached);
  }
  return cached;
}

async function deriveSshHostKeyUncached(secret: string): Promise<SshHostKey> {
  const seed = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8Bytes(`flamingo:ssh-host-key\u0000${secret}`)));
  const pkcs8 = new Uint8Array(new ArrayBuffer(ED25519_PKCS8_PREFIX.byteLength + seed.byteLength));
  pkcs8.set(ED25519_PKCS8_PREFIX, 0);
  pkcs8.set(seed, ED25519_PKCS8_PREFIX.byteLength);

  const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  if (!jwk.x) {
    throw new Error("Ed25519 JWK export did not include public key coordinate 'x'.");
  }
  const publicKeyRaw = fromBase64Url(jwk.x);
  const publicKeyBlob = new SshBufferWriter().writeString("ssh-ed25519").writeString(publicKeyRaw).toUint8Array();
  const authorizedKey = `ssh-ed25519 ${toBase64(publicKeyBlob)}`;
  const fpDigest = new Uint8Array(await crypto.subtle.digest("SHA-256", publicKeyBlob));
  const fingerprint = `SHA256:${toBase64(fpDigest).replace(/=+$/, "")}`;

  return {
    privateKey,
    publicKeyRaw,
    publicKeyBlob,
    authorizedKey,
    fingerprint,
  };
}

/** Sign `payload` with the Ed25519 host key and wrap as an SSH signature blob (`string "ssh-ed25519" || string sig64`). */
export async function signWithHostKey(hostKey: SshHostKey, payload: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const rawSig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, hostKey.privateKey, payload));
  return new SshBufferWriter().writeString("ssh-ed25519").writeString(rawSig).toUint8Array();
}
