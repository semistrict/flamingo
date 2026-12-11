import { utf8Bytes } from "../encoding.ts";
import { signWithHostKey, type SshHostKey } from "./host-key.ts";
import {
  AsyncByteReader,
  concatBytes,
  encodeMpint,
  readUint32BE,
  SshBufferReader,
  SshBufferWriter,
  writeUint32BE,
} from "./wire.ts";

/**
 * Minimal, pure-TypeScript SSH2 server (RFC 4251–4254, RFC 8731, RFC 8709, OpenSSH AES-GCM)
 * built entirely on WebCrypto. Designed to run inside a Cloudflare Worker `connect(socket)`
 * handler or Node.js TCP listener to tunnel `rsync --server` and SFTP v3 (`scp -r`) securely
 * over raw inbound TCP.
 */

const SERVER_BANNER = "SSH-2.0-Flamingo";

// SSH2 message numbers
const SSH_MSG_DISCONNECT = 1;
const SSH_MSG_IGNORE = 2;
const SSH_MSG_UNIMPLEMENTED = 3;
const SSH_MSG_DEBUG = 4;
const SSH_MSG_SERVICE_REQUEST = 5;
const SSH_MSG_SERVICE_ACCEPT = 6;
const SSH_MSG_EXT_INFO = 7;
const SSH_MSG_KEXINIT = 20;
const SSH_MSG_NEWKEYS = 21;
const SSH_MSG_KEX_ECDH_INIT = 30;
const SSH_MSG_KEX_ECDH_REPLY = 31;
const SSH_MSG_USERAUTH_REQUEST = 50;
const SSH_MSG_USERAUTH_FAILURE = 51;
const SSH_MSG_USERAUTH_SUCCESS = 52;
const SSH_MSG_USERAUTH_BANNER = 53;
const SSH_MSG_GLOBAL_REQUEST = 80;
const SSH_MSG_REQUEST_FAILURE = 82;
const SSH_MSG_CHANNEL_OPEN = 90;
const SSH_MSG_CHANNEL_OPEN_CONFIRMATION = 91;
const SSH_MSG_CHANNEL_OPEN_FAILURE = 92;
const SSH_MSG_CHANNEL_WINDOW_ADJUST = 93;
const SSH_MSG_CHANNEL_DATA = 94;
const SSH_MSG_CHANNEL_EXTENDED_DATA = 95;
const SSH_MSG_CHANNEL_EOF = 96;
const SSH_MSG_CHANNEL_CLOSE = 97;
const SSH_MSG_CHANNEL_REQUEST = 98;
const SSH_MSG_CHANNEL_SUCCESS = 99;
const SSH_MSG_CHANNEL_FAILURE = 100;

const SSH_DISCONNECT_PROTOCOL_ERROR = 2;
const SSH_DISCONNECT_KEY_EXCHANGE_FAILED = 3;
const SSH_DISCONNECT_BY_APPLICATION = 11;
const SSH_DISCONNECT_NO_MORE_AUTH_METHODS_AVAILABLE = 14;

const SSH_OPEN_UNKNOWN_CHANNEL_TYPE = 3;
const SSH_EXTENDED_DATA_STDERR = 1;

const SUPPORTED_KEX = [
  "curve25519-sha256",
  "curve25519-sha256@libssh.org",
  "ecdh-sha2-nistp256",
  "kex-strict-s-v00@openssh.com",
] as const;
const SUPPORTED_HOST_KEYS = ["ssh-ed25519"] as const;
const SUPPORTED_CIPHERS = ["aes256-gcm@openssh.com", "aes128-gcm@openssh.com"] as const;
const SUPPORTED_MACS = ["hmac-sha2-256"] as const;
const SUPPORTED_COMPRESSION = ["none"] as const;

const LOCAL_INITIAL_WINDOW = 4 * 1024 * 1024; // 4 MiB
const LOCAL_WINDOW_REPLENISH = 1 * 1024 * 1024; // replenish every 1 MiB consumed
const LOCAL_MAX_PACKET = 32768;
const MAX_SSH_PACKET_BYTES = 512 * 1024;

export interface SshDuplexStream {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

export interface SshChannel {
  /** Stdin stream received from the SSH client. */
  readonly stdin: ReadableStream<Uint8Array>;
  /** Write bytes to channel stdout (respecting SSH window flow control). */
  writeStdout(data: Uint8Array): Promise<void>;
  /** Write bytes to channel stderr (respecting SSH window flow control). */
  writeStderr(data: Uint8Array | string): Promise<void>;
  /** Send EOF, exit-status, and close the channel. */
  exit(code: number): Promise<void>;
}

export interface SshAuthResult<TSession> {
  ok: true;
  session: TSession;
}

export interface SshAuthDenied {
  ok: false;
  banner?: string;
}

export interface SshServerHandlers<TSession> {
  hostKey: SshHostKey;
  /** Validate the SSH username (which carries the short-lived Flamingo sync token). */
  authenticate(username: string): Promise<SshAuthResult<TSession> | SshAuthDenied>;
  /** Handle an `exec` channel request (e.g. `rsync --server ...` or `scp -t ...`). */
  onExec(session: TSession, command: string, channel: SshChannel): Promise<number>;
  /** Handle a `subsystem` channel request (e.g. `sftp`). */
  onSubsystem(session: TSession, subsystem: string, channel: SshChannel): Promise<number>;
}

interface AesGcmCipherState {
  key: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
}

function incrementGcmIv(iv: Uint8Array): void {
  // RFC 5647 §7.1: 4-byte fixed field + 8-byte big-endian unsigned invocation counter.
  for (let i = 11; i >= 4; i--) {
    const next = (iv[i]! + 1) & 0xff;
    iv[i] = next;
    if (next !== 0) break;
  }
}

function pickAlgorithm(clientList: readonly string[], serverList: readonly string[]): string | null {
  for (const alg of clientList) {
    if (serverList.includes(alg)) return alg;
  }
  return null;
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

async function deriveKeyMaterial(
  kMpint: Uint8Array<ArrayBuffer>,
  h: Uint8Array<ArrayBuffer>,
  letter: string,
  sessionId: Uint8Array<ArrayBuffer>,
  neededBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const letterByte = utf8Bytes(letter);
  let block = await sha256(concatBytes(kMpint, h, letterByte, sessionId));
  const chunks: Uint8Array[] = [block];
  let total = block.byteLength;
  while (total < neededBytes) {
    block = await sha256(concatBytes(kMpint, h, block));
    chunks.push(block);
    total += block.byteLength;
  }
  const full = concatBytes(...chunks);
  const out = new Uint8Array(new ArrayBuffer(neededBytes));
  out.set(full.subarray(0, neededBytes));
  return out;
}

function buildKexInitPayload(): Uint8Array<ArrayBuffer> {
  const cookie = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  return new SshBufferWriter()
    .writeByte(SSH_MSG_KEXINIT)
    .writeRaw(cookie)
    .writeNameList(SUPPORTED_KEX)
    .writeNameList(SUPPORTED_HOST_KEYS)
    .writeNameList(SUPPORTED_CIPHERS)
    .writeNameList(SUPPORTED_CIPHERS)
    .writeNameList(SUPPORTED_MACS)
    .writeNameList(SUPPORTED_MACS)
    .writeNameList(SUPPORTED_COMPRESSION)
    .writeNameList(SUPPORTED_COMPRESSION)
    .writeNameList([])
    .writeNameList([])
    .writeBoolean(false)
    .writeUint32(0)
    .toUint8Array();
}

interface ParsedKexInit {
  kexAlgorithms: string[];
  hostKeyAlgorithms: string[];
  ciphersC2S: string[];
  ciphersS2C: string[];
  firstKexPacketFollows: boolean;
}

function parseKexInit(payload: Uint8Array): ParsedKexInit {
  const r = new SshBufferReader(payload, 1); // skip SSH_MSG_KEXINIT byte
  r.readBytes(16); // cookie
  const kexAlgorithms = r.readNameList();
  const hostKeyAlgorithms = r.readNameList();
  const ciphersC2S = r.readNameList();
  const ciphersS2C = r.readNameList();
  r.readNameList(); // mac c2s
  r.readNameList(); // mac s2c
  r.readNameList(); // comp c2s
  r.readNameList(); // comp s2c
  r.readNameList(); // lang c2s
  r.readNameList(); // lang s2c
  const firstKexPacketFollows = r.readBoolean();
  return { kexAlgorithms, hostKeyAlgorithms, ciphersC2S, ciphersS2C, firstKexPacketFollows };
}

interface ChannelState {
  localId: number;
  remoteId: number;
  peerWindow: number;
  peerMaxPacket: number;
  localConsumed: number;
  stdinController: ReadableStreamDefaultController<Uint8Array>;
  stdinClosed: boolean;
  closed: boolean;
  windowWaiters: Array<() => void>;
  task?: Promise<void>;
}

/**
 * Run an SSH2 server session over `stream` until the client disconnects or all channels finish.
 * Always resolves cleanly (closing the writable side on completion or protocol error).
 */
export async function serveSshConnection<TSession>(
  stream: SshDuplexStream,
  handlers: SshServerHandlers<TSession>,
): Promise<void> {
  const reader = new AsyncByteReader(stream.readable);
  const writer = stream.writable.getWriter();

  let writeChain = Promise.resolve();
  let closed = false;
  let inCipher: AesGcmCipherState | null = null;
  let outCipher: AesGcmCipherState | null = null;
  let seqIn = 0;
  let seqOut = 0;
  let sessionId: Uint8Array<ArrayBuffer> | null = null;
  let strictKex = false;
  let kexCompletedOnce = false;
  let authenticatedSession: { value: TSession } | null = null;
  let nextChannelId = 0;
  const channels = new Map<number, ChannelState>();

  const enqueueWrite = (fn: () => Promise<void>): Promise<void> => {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => undefined);
    return next;
  };

  const writeRaw = (bytes: Uint8Array): Promise<void> =>
    enqueueWrite(async () => {
      if (closed) return;
      await writer.write(bytes);
    });

  const sendPacket = (payload: Uint8Array): Promise<void> =>
    enqueueWrite(async () => {
      if (closed) return;
      if (!outCipher) {
        const blockSize = 8;
        const base = 4 + 1 + payload.byteLength;
        let padLen = blockSize - (base % blockSize);
        if (padLen < 4) padLen += blockSize;
        const packetLen = 1 + payload.byteLength + padLen;
        const frame = new Uint8Array(new ArrayBuffer(4 + packetLen));
        new DataView(frame.buffer).setUint32(0, packetLen, false);
        frame[4] = padLen;
        frame.set(payload, 5);
        crypto.getRandomValues(frame.subarray(5 + payload.byteLength));
        seqOut = (seqOut + 1) >>> 0;
        await writer.write(frame);
        return;
      }

      // OpenSSH aes*-gcm@openssh.com: 4-byte plaintext length as AAD; encrypted [padLen][payload][pad] padded to 16 bytes.
      const blockSize = 16;
      const base = 1 + payload.byteLength;
      let padLen = blockSize - (base % blockSize);
      if (padLen < 4) padLen += blockSize;
      const packetLen = base + padLen;
      const aad = writeUint32BE(packetLen);
      const plaintext = new Uint8Array(new ArrayBuffer(packetLen));
      plaintext[0] = padLen;
      plaintext.set(payload, 1);
      crypto.getRandomValues(plaintext.subarray(1 + payload.byteLength));

      const ciphertext = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: "AES-GCM", iv: outCipher.iv, additionalData: aad, tagLength: 128 },
          outCipher.key,
          plaintext,
        ),
      );
      incrementGcmIv(outCipher.iv);
      seqOut = (seqOut + 1) >>> 0;
      await writer.write(concatBytes(aad, ciphertext));
    });

  const readPacket = async (): Promise<Uint8Array<ArrayBuffer> | null> => {
    const lenBytes = await reader.readExactOrEof(4);
    if (!lenBytes) return null;
    const packetLen = readUint32BE(lenBytes, 0);
    if (packetLen < 2 || packetLen > MAX_SSH_PACKET_BYTES) {
      throw new Error(`Invalid SSH packet length: ${packetLen}`);
    }

    if (!inCipher) {
      const body = await reader.readExact(packetLen);
      seqIn = (seqIn + 1) >>> 0;
      const padLen = body[0]!;
      const payloadLen = packetLen - 1 - padLen;
      if (payloadLen < 0) throw new Error("Invalid SSH padding length.");
      const payload = new Uint8Array(new ArrayBuffer(payloadLen));
      payload.set(body.subarray(1, 1 + payloadLen));
      return payload;
    }

    const encAndTag = await reader.readExact(packetLen + 16);
    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: inCipher.iv, additionalData: lenBytes, tagLength: 128 },
        inCipher.key,
        encAndTag,
      ),
    );
    incrementGcmIv(inCipher.iv);
    seqIn = (seqIn + 1) >>> 0;
    const padLen = plaintext[0]!;
    const payloadLen = packetLen - 1 - padLen;
    if (payloadLen < 0) throw new Error("Invalid SSH encrypted padding length.");
    const payload = new Uint8Array(new ArrayBuffer(payloadLen));
    payload.set(plaintext.subarray(1, 1 + payloadLen));
    return payload;
  };

  const sendDisconnect = async (code: number, description: string): Promise<void> => {
    try {
      await sendPacket(
        new SshBufferWriter()
          .writeByte(SSH_MSG_DISCONNECT)
          .writeUint32(code)
          .writeString(description)
          .writeString("")
          .toUint8Array(),
      );
    } catch {
      // Socket may already be closed.
    }
  };

  const runKeyExchange = async (
    clientVersion: string,
    clientKexInitPayload: Uint8Array<ArrayBuffer>,
  ): Promise<void> => {
    const serverKexInitPayload = buildKexInitPayload();
    await sendPacket(serverKexInitPayload);

    const clientKex = parseKexInit(clientKexInitPayload);
    if (!kexCompletedOnce && clientKex.kexAlgorithms.includes("kex-strict-c-v00@openssh.com")) {
      strictKex = true;
    }

    const kexAlg = pickAlgorithm(clientKex.kexAlgorithms, [
      "curve25519-sha256",
      "curve25519-sha256@libssh.org",
      "ecdh-sha2-nistp256",
    ]);
    const hostKeyAlg = pickAlgorithm(clientKex.hostKeyAlgorithms, SUPPORTED_HOST_KEYS);
    const cipherC2S = pickAlgorithm(clientKex.ciphersC2S, SUPPORTED_CIPHERS);
    const cipherS2C = pickAlgorithm(clientKex.ciphersS2C, SUPPORTED_CIPHERS);

    if (!kexAlg || !hostKeyAlg || !cipherC2S || !cipherS2C) {
      await sendDisconnect(SSH_DISCONNECT_KEY_EXCHANGE_FAILED, "No mutually supported SSH algorithm.");
      throw new Error("SSH algorithm negotiation failed.");
    }

    // If the client sent a guessed KEX packet for a different KEX algorithm, skip it per RFC 4253 §7.1.
    if (clientKex.firstKexPacketFollows && clientKex.kexAlgorithms[0] !== kexAlg) {
      await readPacket();
    }

    // Wait for SSH_MSG_KEX_ECDH_INIT (30)
    let kexInitMsg: Uint8Array<ArrayBuffer> | null = null;
    while (!kexInitMsg) {
      const pkt = await readPacket();
      if (!pkt || pkt.byteLength === 0) throw new Error("EOF during key exchange.");
      const type = pkt[0]!;
      if (type === SSH_MSG_KEX_ECDH_INIT) {
        kexInitMsg = pkt;
      } else if (!strictKex && (type === SSH_MSG_IGNORE || type === SSH_MSG_DEBUG)) {
        continue;
      } else {
        await sendDisconnect(SSH_DISCONNECT_PROTOCOL_ERROR, `Unexpected packet ${type} during key exchange.`);
        throw new Error(`Unexpected SSH packet ${type} during KEX.`);
      }
    }

    const qc = new SshBufferReader(kexInitMsg, 1).readStringBytes();
    let qs: Uint8Array<ArrayBuffer>;
    let sharedSecret: Uint8Array<ArrayBuffer>;

    if (kexAlg === "curve25519-sha256" || kexAlg === "curve25519-sha256@libssh.org") {
      if (qc.byteLength !== 32) {
        throw new Error(`Invalid X25519 client public key length: ${qc.byteLength}`);
      }
      const ephemeral = (await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
      const clientPub = await crypto.subtle.importKey("raw", qc, { name: "X25519" }, false, []);
      qs = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
      sharedSecret = new Uint8Array(
        await crypto.subtle.deriveBits({ name: "X25519", public: clientPub }, ephemeral.privateKey, 256),
      );
      if (sharedSecret.every((b) => b === 0)) {
        throw new Error("Rejected all-zero X25519 shared secret.");
      }
    } else {
      const ephemeral = (await crypto.subtle.generateKey(
        { name: "ECDH", namedCurve: "P-256" },
        true,
        ["deriveBits"],
      )) as CryptoKeyPair;
      const clientPub = await crypto.subtle.importKey("raw", qc, { name: "ECDH", namedCurve: "P-256" }, false, []);
      qs = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
      sharedSecret = new Uint8Array(
        await crypto.subtle.deriveBits({ name: "ECDH", public: clientPub }, ephemeral.privateKey, 256),
      );
    }

    const kMpint = encodeMpint(sharedSecret);
    const hashInput = new SshBufferWriter()
      .writeString(clientVersion)
      .writeString(SERVER_BANNER)
      .writeString(clientKexInitPayload)
      .writeString(serverKexInitPayload)
      .writeString(handlers.hostKey.publicKeyBlob)
      .writeString(qc)
      .writeString(qs)
      .writeRaw(kMpint)
      .toUint8Array();
    const exchangeHash = await sha256(hashInput);
    if (!sessionId) {
      sessionId = exchangeHash;
    }

    const signature = await signWithHostKey(handlers.hostKey, exchangeHash);

    await sendPacket(
      new SshBufferWriter()
        .writeByte(SSH_MSG_KEX_ECDH_REPLY)
        .writeString(handlers.hostKey.publicKeyBlob)
        .writeString(qs)
        .writeString(signature)
        .toUint8Array(),
    );

    const c2sKeyLen = cipherC2S === "aes256-gcm@openssh.com" ? 32 : 16;
    const s2cKeyLen = cipherS2C === "aes256-gcm@openssh.com" ? 32 : 16;
    const [ivC2S, ivS2C, rawKeyC2S, rawKeyS2C] = await Promise.all([
      deriveKeyMaterial(kMpint, exchangeHash, "A", sessionId, 12),
      deriveKeyMaterial(kMpint, exchangeHash, "B", sessionId, 12),
      deriveKeyMaterial(kMpint, exchangeHash, "C", sessionId, c2sKeyLen),
      deriveKeyMaterial(kMpint, exchangeHash, "D", sessionId, s2cKeyLen),
    ]);
    const [keyC2S, keyS2C] = await Promise.all([
      crypto.subtle.importKey("raw", rawKeyC2S, { name: "AES-GCM", length: c2sKeyLen * 8 }, false, ["decrypt"]),
      crypto.subtle.importKey("raw", rawKeyS2C, { name: "AES-GCM", length: s2cKeyLen * 8 }, false, ["encrypt"]),
    ]);

    // Send NEWKEYS and immediately switch outbound cipher under the write lock.
    await enqueueWrite(async () => {
      if (closed) return;
      // Temporarily send NEWKEYS under previous cipher by calling inner logic directly:
      const newKeysPayload = new Uint8Array(new ArrayBuffer(1));
      newKeysPayload[0] = SSH_MSG_NEWKEYS;
      if (!outCipher) {
        const frame = new Uint8Array(new ArrayBuffer(16));
        new DataView(frame.buffer).setUint32(0, 12, false);
        frame[4] = 10; // padLen: 4 + 1 + 1 + 10 = 16
        frame[5] = SSH_MSG_NEWKEYS;
        crypto.getRandomValues(frame.subarray(6));
        await writer.write(frame);
      } else {
        const aad = writeUint32BE(16);
        const pt = new Uint8Array(new ArrayBuffer(16));
        pt[0] = 14; // 1 + 1 + 14 = 16
        pt[1] = SSH_MSG_NEWKEYS;
        crypto.getRandomValues(pt.subarray(2));
        const ct = new Uint8Array(
          await crypto.subtle.encrypt(
            { name: "AES-GCM", iv: outCipher.iv, additionalData: aad, tagLength: 128 },
            outCipher.key,
            pt,
          ),
        );
        incrementGcmIv(outCipher.iv);
        await writer.write(concatBytes(aad, ct));
      }
      outCipher = { key: keyS2C, iv: ivS2C };
      seqOut = strictKex ? 0 : (seqOut + 1) >>> 0;
    });

    // Wait for client's SSH_MSG_NEWKEYS (21)
    while (true) {
      const pkt = await readPacket();
      if (!pkt || pkt.byteLength === 0) throw new Error("EOF waiting for NEWKEYS.");
      if (pkt[0] === SSH_MSG_NEWKEYS) {
        inCipher = { key: keyC2S, iv: ivC2S };
        if (strictKex) seqIn = 0;
        kexCompletedOnce = true;
        return;
      }
      if (!strictKex && (pkt[0] === SSH_MSG_IGNORE || pkt[0] === SSH_MSG_DEBUG)) {
        continue;
      }
      await sendDisconnect(SSH_DISCONNECT_PROTOCOL_ERROR, `Expected NEWKEYS, got ${pkt[0]}.`);
      throw new Error(`Expected NEWKEYS, got ${pkt[0]}.`);
    }
  };

  const writeChannelChunked = async (
    ch: ChannelState,
    data: Uint8Array,
    extendedDataType?: number,
  ): Promise<void> => {
    let offset = 0;
    while (offset < data.byteLength) {
      if (ch.closed || closed) return;
      while (ch.peerWindow === 0 && !ch.closed && !closed) {
        await new Promise<void>((resolve) => {
          ch.windowWaiters.push(resolve);
        });
      }
      if (ch.closed || closed) return;
      const chunkLen = Math.min(data.byteLength - offset, ch.peerWindow, ch.peerMaxPacket, LOCAL_MAX_PACKET);
      const slice = data.subarray(offset, offset + chunkLen);
      ch.peerWindow -= chunkLen;
      offset += chunkLen;

      if (extendedDataType !== undefined) {
        await sendPacket(
          new SshBufferWriter()
            .writeByte(SSH_MSG_CHANNEL_EXTENDED_DATA)
            .writeUint32(ch.remoteId)
            .writeUint32(extendedDataType)
            .writeString(slice)
            .toUint8Array(),
        );
      } else {
        await sendPacket(
          new SshBufferWriter()
            .writeByte(SSH_MSG_CHANNEL_DATA)
            .writeUint32(ch.remoteId)
            .writeString(slice)
            .toUint8Array(),
        );
      }
    }
  };

  const wakeAllChannels = (): void => {
    for (const ch of channels.values()) {
      ch.closed = true;
      if (!ch.stdinClosed) {
        ch.stdinClosed = true;
        try {
          ch.stdinController.close();
        } catch {
          // ignore
        }
      }
      const waiters = ch.windowWaiters.splice(0);
      for (const w of waiters) w();
    }
  };

  try {
    // 1. Version exchange (RFC 4253 §4.2)
    await writeRaw(utf8Bytes(`${SERVER_BANNER}\r\n`));
    let clientVersion = "";
    for (let i = 0; i < 32; i++) {
      const line = await reader.readLine(255);
      if (line.startsWith("SSH-2.0-")) {
        clientVersion = line;
        break;
      }
      if (line.startsWith("SSH-")) {
        throw new Error(`Unsupported SSH protocol version: ${line}`);
      }
    }
    if (!clientVersion) {
      throw new Error("Missing SSH-2.0 client identification string.");
    }

    // 2. Initial key exchange
    const firstPkt = await readPacket();
    if (!firstPkt || firstPkt[0] !== SSH_MSG_KEXINIT) {
      await sendDisconnect(SSH_DISCONNECT_PROTOCOL_ERROR, "Expected KEXINIT.");
      return;
    }
    await runKeyExchange(clientVersion, firstPkt);

    // 3. Main packet loop (service auth, channels, rekeying)
    while (true) {
      const pkt = await readPacket();
      if (!pkt || pkt.byteLength === 0) break;
      const msgType = pkt[0]!;

      switch (msgType) {
        case SSH_MSG_IGNORE:
        case SSH_MSG_DEBUG:
        case SSH_MSG_EXT_INFO:
          break;

        case SSH_MSG_DISCONNECT:
          return;

        case SSH_MSG_KEXINIT:
          await runKeyExchange(clientVersion, pkt);
          break;

        case SSH_MSG_SERVICE_REQUEST: {
          const service = new SshBufferReader(pkt, 1).readString();
          if (service !== "ssh-userauth") {
            await sendDisconnect(SSH_DISCONNECT_PROTOCOL_ERROR, `Unsupported service: ${service}`);
            return;
          }
          await sendPacket(
            new SshBufferWriter().writeByte(SSH_MSG_SERVICE_ACCEPT).writeString(service).toUint8Array(),
          );
          break;
        }

        case SSH_MSG_USERAUTH_REQUEST: {
          const r = new SshBufferReader(pkt, 1);
          const username = r.readString();
          const service = r.readString();
          const method = r.readString();
          if (service !== "ssh-connection") {
            await sendDisconnect(SSH_DISCONNECT_PROTOCOL_ERROR, `Unsupported auth service: ${service}`);
            return;
          }
          if (authenticatedSession) {
            await sendPacket(new Uint8Array([SSH_MSG_USERAUTH_SUCCESS]));
            break;
          }
          const result = await handlers.authenticate(username);
          if (result.ok) {
            authenticatedSession = { value: result.session };
            await sendPacket(new Uint8Array([SSH_MSG_USERAUTH_SUCCESS]));
          } else {
            if (result.banner) {
              await sendPacket(
                new SshBufferWriter()
                  .writeByte(SSH_MSG_USERAUTH_BANNER)
                  .writeString(`${result.banner}\r\n`)
                  .writeString("en")
                  .toUint8Array(),
              );
            }
            if (method === "none") {
              await sendDisconnect(
                SSH_DISCONNECT_NO_MORE_AUTH_METHODS_AVAILABLE,
                result.banner ?? "Invalid or expired Flamingo sync token.",
              );
              return;
            }
            await sendPacket(
              new SshBufferWriter()
                .writeByte(SSH_MSG_USERAUTH_FAILURE)
                .writeNameList([])
                .writeBoolean(false)
                .toUint8Array(),
            );
          }
          break;
        }

        case SSH_MSG_GLOBAL_REQUEST: {
          const r = new SshBufferReader(pkt, 1);
          r.readString(); // request name
          const wantReply = r.readBoolean();
          if (wantReply) {
            await sendPacket(new Uint8Array([SSH_MSG_REQUEST_FAILURE]));
          }
          break;
        }

        case SSH_MSG_CHANNEL_OPEN: {
          if (!authenticatedSession) {
            await sendDisconnect(SSH_DISCONNECT_PROTOCOL_ERROR, "Not authenticated.");
            return;
          }
          const r = new SshBufferReader(pkt, 1);
          const channelType = r.readString();
          const remoteId = r.readUint32();
          const peerWindow = r.readUint32();
          const peerMaxPacket = r.readUint32();

          if (channelType !== "session") {
            await sendPacket(
              new SshBufferWriter()
                .writeByte(SSH_MSG_CHANNEL_OPEN_FAILURE)
                .writeUint32(remoteId)
                .writeUint32(SSH_OPEN_UNKNOWN_CHANNEL_TYPE)
                .writeString(`Unsupported channel type: ${channelType}`)
                .writeString("")
                .toUint8Array(),
            );
            break;
          }

          const localId = nextChannelId++;
          let stdinController!: ReadableStreamDefaultController<Uint8Array>;
          const stdin = new ReadableStream<Uint8Array>({
            start(controller) {
              stdinController = controller;
            },
          });
          const ch: ChannelState = {
            localId,
            remoteId,
            peerWindow,
            peerMaxPacket: Math.max(1024, peerMaxPacket),
            localConsumed: 0,
            stdinController,
            stdinClosed: false,
            closed: false,
            windowWaiters: [],
          };
          // Attach stdin stream so channel requests can read it
          (ch as ChannelState & { stdin: ReadableStream<Uint8Array> }).stdin = stdin;
          channels.set(localId, ch);

          await sendPacket(
            new SshBufferWriter()
              .writeByte(SSH_MSG_CHANNEL_OPEN_CONFIRMATION)
              .writeUint32(remoteId)
              .writeUint32(localId)
              .writeUint32(LOCAL_INITIAL_WINDOW)
              .writeUint32(LOCAL_MAX_PACKET)
              .toUint8Array(),
          );
          break;
        }

        case SSH_MSG_CHANNEL_WINDOW_ADJUST: {
          const r = new SshBufferReader(pkt, 1);
          const localId = r.readUint32();
          const add = r.readUint32();
          const ch = channels.get(localId);
          if (ch) {
            ch.peerWindow += add;
            const waiters = ch.windowWaiters.splice(0);
            for (const w of waiters) w();
          }
          break;
        }

        case SSH_MSG_CHANNEL_DATA: {
          const r = new SshBufferReader(pkt, 1);
          const localId = r.readUint32();
          const data = r.readStringBytes();
          const ch = channels.get(localId);
          if (ch && !ch.stdinClosed) {
            ch.stdinController.enqueue(data);
            ch.localConsumed += data.byteLength;
            if (ch.localConsumed >= LOCAL_WINDOW_REPLENISH) {
              const adjust = ch.localConsumed;
              ch.localConsumed = 0;
              await sendPacket(
                new SshBufferWriter()
                  .writeByte(SSH_MSG_CHANNEL_WINDOW_ADJUST)
                  .writeUint32(ch.remoteId)
                  .writeUint32(adjust)
                  .toUint8Array(),
              );
            }
          }
          break;
        }

        case SSH_MSG_CHANNEL_EOF: {
          const localId = new SshBufferReader(pkt, 1).readUint32();
          const ch = channels.get(localId);
          if (ch && !ch.stdinClosed) {
            ch.stdinClosed = true;
            try {
              ch.stdinController.close();
            } catch {
              // ignore
            }
          }
          break;
        }

        case SSH_MSG_CHANNEL_CLOSE: {
          const localId = new SshBufferReader(pkt, 1).readUint32();
          const ch = channels.get(localId);
          if (ch) {
            if (!ch.stdinClosed) {
              ch.stdinClosed = true;
              try {
                ch.stdinController.close();
              } catch {
                // ignore
              }
            }
            if (!ch.closed) {
              ch.closed = true;
              await sendPacket(
                new SshBufferWriter().writeByte(SSH_MSG_CHANNEL_CLOSE).writeUint32(ch.remoteId).toUint8Array(),
              );
            }
            const waiters = ch.windowWaiters.splice(0);
            for (const w of waiters) w();
            channels.delete(localId);
          }
          break;
        }

        case SSH_MSG_CHANNEL_REQUEST: {
          if (!authenticatedSession) break;
          const r = new SshBufferReader(pkt, 1);
          const localId = r.readUint32();
          const reqType = r.readString();
          const wantReply = r.readBoolean();
          const ch = channels.get(localId) as (ChannelState & { stdin: ReadableStream<Uint8Array> }) | undefined;
          if (!ch) break;

          const makeApi = (): SshChannel => {
            let exited = false;
            return {
              stdin: ch.stdin,
              writeStdout: (data) => writeChannelChunked(ch, data),
              writeStderr: (data) =>
                writeChannelChunked(ch, typeof data === "string" ? utf8Bytes(data) : data, SSH_EXTENDED_DATA_STDERR),
              exit: async (code) => {
                if (exited || ch.closed) return;
                exited = true;
                await sendPacket(
                  new SshBufferWriter().writeByte(SSH_MSG_CHANNEL_EOF).writeUint32(ch.remoteId).toUint8Array(),
                );
                await sendPacket(
                  new SshBufferWriter()
                    .writeByte(SSH_MSG_CHANNEL_REQUEST)
                    .writeUint32(ch.remoteId)
                    .writeString("exit-status")
                    .writeBoolean(false)
                    .writeUint32(code >>> 0)
                    .toUint8Array(),
                );
                ch.closed = true;
                await sendPacket(
                  new SshBufferWriter().writeByte(SSH_MSG_CHANNEL_CLOSE).writeUint32(ch.remoteId).toUint8Array(),
                );
                const waiters = ch.windowWaiters.splice(0);
                for (const w of waiters) w();
              },
            };
          };

          if (reqType === "exec") {
            const command = r.readString();
            if (wantReply) {
              await sendPacket(
                new SshBufferWriter().writeByte(SSH_MSG_CHANNEL_SUCCESS).writeUint32(ch.remoteId).toUint8Array(),
              );
            }
            const api = makeApi();
            const session = authenticatedSession.value;
            ch.task = (async () => {
              let exitCode = 1;
              try {
                exitCode = await handlers.onExec(session, command, api);
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                await api.writeStderr(`flamingo sync error: ${msg}\n`).catch(() => undefined);
                exitCode = 1;
              }
              await api.exit(exitCode);
            })();
          } else if (reqType === "subsystem") {
            const subsystem = r.readString();
            if (wantReply) {
              await sendPacket(
                new SshBufferWriter().writeByte(SSH_MSG_CHANNEL_SUCCESS).writeUint32(ch.remoteId).toUint8Array(),
              );
            }
            const api = makeApi();
            const session = authenticatedSession.value;
            ch.task = (async () => {
              let exitCode = 1;
              try {
                exitCode = await handlers.onSubsystem(session, subsystem, api);
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                await api.writeStderr(`flamingo sync error: ${msg}\n`).catch(() => undefined);
                exitCode = 1;
              }
              await api.exit(exitCode);
            })();
          } else if (reqType === "env") {
            // Silently accept env vars if requested
            if (wantReply) {
              await sendPacket(
                new SshBufferWriter().writeByte(SSH_MSG_CHANNEL_SUCCESS).writeUint32(ch.remoteId).toUint8Array(),
              );
            }
          } else {
            if (wantReply) {
              await sendPacket(
                new SshBufferWriter().writeByte(SSH_MSG_CHANNEL_FAILURE).writeUint32(ch.remoteId).toUint8Array(),
              );
            }
          }
          break;
        }

        default:
          await sendPacket(
            new SshBufferWriter()
              .writeByte(SSH_MSG_UNIMPLEMENTED)
              .writeUint32((seqIn - 1) >>> 0)
              .toUint8Array(),
          );
          break;
      }
    }

    // Wait for any active channel tasks to finish flushing exit-status/close before closing socket.
    const tasks = [...channels.values()].map((c) => c.task).filter((t): t is Promise<void> => Boolean(t));
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  } catch (err) {
    await sendDisconnect(
      SSH_DISCONNECT_BY_APPLICATION,
      err instanceof Error ? err.message : "SSH session terminated.",
    );
  } finally {
    wakeAllChannels();
    await writeChain.catch(() => undefined);
    closed = true;
    await reader.cancel();
    try {
      await writer.close();
    } catch {
      // ignore close errors on already-closed sockets
    } finally {
      try {
        writer.releaseLock();
      } catch {
        // ignore
      }
    }
  }
}
