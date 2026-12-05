import type {
  ActiveRulesBundle,
  AuthContext,
  BatchOperation,
  DatabaseRulesBundle,
  QueryRequest,
  QueryResponse,
  RecordEnvelope,
  UsageEvent,
} from "@flamingo/protocol";

export interface MutationEventEnvelope {
  tenantId: string;
  databaseId: string;
  seq: number;
  collectionPath: string;
  collectionName: string;
  before: RecordEnvelope | null;
  after: RecordEnvelope | null;
}

/** Adapter seam for Cloudflare DO SQLite (v1) and a future self-hosted Postgres runtime. */
export interface StorageAdapter {
  getRecord(path: string, auth: AuthContext): Promise<RecordEnvelope | null>;
  queryRecords(req: QueryRequest, auth: AuthContext): Promise<QueryResponse>;
  createRecord(
    collection: string,
    data: Record<string, unknown>,
    auth: AuthContext,
    opts?: { id?: string; idempotencyKey?: string },
  ): Promise<RecordEnvelope>;
  updateRecord(
    path: string,
    patch: Record<string, unknown>,
    auth: AuthContext,
    opts?: { ifVersion?: number; idempotencyKey?: string },
  ): Promise<RecordEnvelope>;
  deleteRecord(
    path: string,
    auth: AuthContext,
    opts?: { ifVersion?: number; idempotencyKey?: string },
  ): Promise<{ deleted: true; path: string }>;
  batch(
    operations: BatchOperation[],
    auth: AuthContext,
    opts?: { idempotencyKey?: string },
  ): Promise<{ results: unknown[] }>;
  getRules(): Promise<ActiveRulesBundle>;
  applyRules(bundle: DatabaseRulesBundle, auth: AuthContext): Promise<{ version: number }>;
}

/** Adapter seam for in-DO hibernating WebSockets (v1) and future Node/Redis Pub/Sub. */
export interface RealtimeBus {
  publish(event: MutationEventEnvelope): Promise<void>;
}

/** Adapter seam for Cloudflare R2 + aws4fetch (v1) and future S3/MinIO. */
export interface AssetStore {
  head(objectKey: string): Promise<{ sizeBytes: number; etag?: string } | null>;
  put(objectKey: string, body: ArrayBuffer | Uint8Array, contentType: string): Promise<void>;
  delete(objectKeys: string[]): Promise<void>;
  presignPut(params: {
    objectKey: string;
    contentType: string;
    contentLength: number;
    expiresInSeconds?: number;
  }): Promise<{ url: string; headers: Record<string, string>; expiresAt: string }>;
  presignGet(params: {
    objectKey: string;
    expiresInSeconds?: number;
  }): Promise<{ url: string; expiresAt: string }>;
}

/** Adapter seam for DatabaseDO -> TenantDO RPC (v1) and future Stripe/OpenMeter/Postgres sinks. */
export interface MeterSink {
  ingest(events: UsageEvent[]): Promise<void>;
}
