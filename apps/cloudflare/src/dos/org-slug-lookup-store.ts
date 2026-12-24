/**
 * One organization URL slug (`slug:<orgSlug>`), hosted on a dedicated `UserDO` instance via
 * `ctx.storage.kv` — zero global registry DO, zero D1.
 *
 * Misses immediately erase the instance so probing random slugs leaves nothing behind in storage.
 */

const SLUG_KEY = "org-slug";

interface OrgSlugRecord {
  orgId: string;
  updatedAt: string;
}

export class OrgSlugLookupStore {
  constructor(private readonly storage: DurableObjectStorage) {}

  /** Resolve this slug to its Flamingo `orgId`, or `null` (erasing empty instances on miss). */
  async resolve(): Promise<string | null> {
    const record = this.storage.kv.get<OrgSlugRecord>(SLUG_KEY);
    if (!record) {
      await this.storage.deleteAll();
      return null;
    }
    return record.orgId;
  }

  /**
   * Claim this slug for `orgId`. Idempotent when `orgId` already owns it.
   * Returns `false` if a different organization already holds this slug.
   */
  async claim(orgId: string): Promise<boolean> {
    const existing = this.storage.kv.get<OrgSlugRecord>(SLUG_KEY);
    if (existing && existing.orgId !== orgId) {
      return false;
    }
    if (!existing) {
      this.storage.kv.put<OrgSlugRecord>(SLUG_KEY, {
        orgId,
        updatedAt: new Date().toISOString(),
      });
    }
    return true;
  }

  /** Take the owner (`null`: none) that the organization directory, which decides, gives this slug. */
  async follow(orgId: string | null): Promise<void> {
    if (orgId === null) {
      await this.storage.deleteAll();
    } else if (this.storage.kv.get<OrgSlugRecord>(SLUG_KEY)?.orgId !== orgId) {
      this.storage.kv.put<OrgSlugRecord>(SLUG_KEY, { orgId, updatedAt: new Date().toISOString() });
    }
  }

  /** Release this slug if it is currently owned by `orgId`. */
  async release(orgId: string): Promise<boolean> {
    const existing = this.storage.kv.get<OrgSlugRecord>(SLUG_KEY);
    if (!existing || existing.orgId !== orgId) {
      if (!existing) await this.storage.deleteAll();
      return false;
    }
    await this.storage.deleteAll();
    return true;
  }
}
