import { sha256Hex, timingSafeEqualStrings } from "@flamingo/core";

/** Who approved a device login, and what for. The tokens are minted when the device redeems it. */
export interface DeviceApproval {
  orgId: string;
  userId: string;
  userName: string | null;
  scopes: string[];
}

export interface OpenDeviceCodeInput {
  secret: string;
  /** What the client calls itself. Self-reported: the approval page says so. */
  deviceName: string;
  scopes: string[];
  expiresAt: number;
  intervalMs: number;
}

/** What the approval page shows. */
export interface PendingDeviceCode {
  deviceName: string;
  scopes: string[];
  expiresAt: number;
}

export type DeviceCodeRedemption =
  | { status: "pending" | "slow_down" | "denied" | "unknown" }
  | { status: "approved"; deviceName: string; approval: DeviceApproval };

interface DeviceCodeRecord extends PendingDeviceCode {
  secretHash: string;
  intervalMs: number;
  /** `null` until the user decides. */
  decision: { approval: DeviceApproval | null } | null;
}

const RECORD_KEY = "device-code";
/** Clients polling exactly on the interval arrive a little early or late. */
const POLL_TOLERANCE_MS = 1_000;

/**
 * One pending device login: the only data of the Durable Object named after its user code. The
 * object erases itself once the login is redeemed, refused or expired, so codes leave nothing behind.
 */
export class DeviceCodeStore {
  /** In memory only: losing it when the object is evicted merely forgives one early poll. */
  #lastPolledAt = 0;

  constructor(private readonly storage: DurableObjectStorage) {}

  /** Start a login under this user code; `false` when another one is using it. */
  async open(input: OpenDeviceCodeInput): Promise<boolean> {
    const { secret, ...request } = input;
    const secretHash = await sha256Hex(secret);
    if (this.#read()) return false;
    this.storage.kv.put<DeviceCodeRecord>(RECORD_KEY, { ...request, secretHash, decision: null });
    await this.storage.setAlarm(input.expiresAt);
    return true;
  }

  /** The login waiting for a decision, or `null`. */
  async pending(): Promise<PendingDeviceCode | null> {
    const record = this.#read();
    if (!record) {
      // Looking up a mistyped code created this object: do not keep it.
      await this.erase();
      return null;
    }
    if (record.decision) return null;
    return { deviceName: record.deviceName, scopes: record.scopes, expiresAt: record.expiresAt };
  }

  /** Approve the login, or refuse it with `null`. Returns `false` when nothing is waiting any more. */
  async decide(approval: DeviceApproval | null): Promise<boolean> {
    const record = this.#read();
    if (!record || record.decision) return false;
    this.storage.kv.put<DeviceCodeRecord>(RECORD_KEY, { ...record, decision: { approval } });
    return true;
  }

  /** The device asks for the outcome. A decision is handed out once. */
  async redeem(secret: string): Promise<DeviceCodeRedemption> {
    const secretHash = await sha256Hex(secret);
    const matches = await timingSafeEqualStrings(this.#read()?.secretHash ?? "", secretHash);
    // Read again: another request may have run while hashing. From here to the erase nothing waits.
    const record = this.#read();
    // Polling with an invented code created this object: do not keep it.
    if (!record) await this.erase();
    if (!record || !matches) return { status: "unknown" };

    if (!record.decision) {
      const now = Date.now();
      const early = now - this.#lastPolledAt < record.intervalMs - POLL_TOLERANCE_MS;
      this.#lastPolledAt = now;
      return { status: early ? "slow_down" : "pending" };
    }
    this.storage.kv.delete(RECORD_KEY);
    await this.erase();
    const { approval } = record.decision;
    return approval ? { status: "approved", deviceName: record.deviceName, approval } : { status: "denied" };
  }

  /** The alarm set by `open`. Erases nothing in an object that never held a code. */
  async expire(): Promise<void> {
    if (this.storage.kv.get(RECORD_KEY)) await this.erase();
  }

  private async erase(): Promise<void> {
    await this.storage.deleteAll();
  }

  #read(): DeviceCodeRecord | null {
    const record = this.storage.kv.get<DeviceCodeRecord>(RECORD_KEY);
    return record && record.expiresAt > Date.now() ? record : null;
  }
}
