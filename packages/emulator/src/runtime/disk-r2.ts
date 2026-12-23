import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Local-filesystem `R2Bucket` implementation for `@flamingo/emulator`.
 *
 * Persists objects and metadata under `<dataDir>/assets/` and faithfully enforces
 * customer-supplied encryption key hashes (SSE-C `ssecKey`), `If-None-Match: *`,
 * byte `Range` reads, and multipart uploads so `R2AssetStore` runs unmodified.
 */

interface StoredObjectMeta {
  key: string;
  size: number;
  etag: string;
  httpEtag: string;
  uploaded: string;
  contentType: string;
  ssecKeySha256: string | null;
}

interface MultipartUploadMeta {
  uploadId: string;
  key: string;
  contentType: string;
  ssecKeySha256: string | null;
}

function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function ssecKeyHash(ssecKey: ArrayBuffer | ArrayBufferView | string | undefined): string | null {
  if (!ssecKey) return null;
  if (typeof ssecKey === "string") {
    return createHash("sha256").update(Buffer.from(ssecKey, "hex")).digest("hex");
  }
  const bytes =
    ssecKey instanceof ArrayBuffer
      ? new Uint8Array(ssecKey)
      : new Uint8Array(ssecKey.buffer, ssecKey.byteOffset, ssecKey.byteLength);
  return createHash("sha256").update(bytes).digest("hex");
}

async function toBuffer(
  value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
): Promise<Buffer> {
  if (value === null) return Buffer.alloc(0);
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof Blob) {
    return Buffer.from(await value.arrayBuffer());
  }
  const reader = (value as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    if (chunk) chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
  }
  return Buffer.concat(chunks);
}

function bufferToStream(buf: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (buf.byteLength > 0) controller.enqueue(buf);
      controller.close();
    },
  });
}

type LocalR2Range =
  | { offset?: number; length?: number }
  | { suffix: number }
  | Headers;

interface LocalR2Object {
  key: string;
  version: string;
  size: number;
  etag: string;
  httpEtag: string;
  checksums: { toJSON(): Record<string, unknown> };
  uploaded: Date;
  httpMetadata: { contentType?: string };
  customMetadata: Record<string, string>;
  range?: { offset: number; length: number };
  storageClass: string;
  writeHttpMetadata(headers: Headers): void;
}

interface LocalR2ObjectBody extends LocalR2Object {
  readonly body: ReadableStream<Uint8Array>;
  readonly bodyUsed: boolean;
  arrayBuffer(): Promise<ArrayBuffer>;
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
  json<T>(): Promise<T>;
  blob(): Promise<Blob>;
}

interface LocalR2GetOptions {
  range?: LocalR2Range;
  ssecKey?: ArrayBuffer | ArrayBufferView | string;
}

interface LocalR2PutOptions {
  onlyIf?: Headers | { etagDoesNotMatch?: string };
  httpMetadata?: Headers | { contentType?: string };
  ssecKey?: ArrayBuffer | ArrayBufferView | string;
}

interface LocalR2MultipartOptions {
  httpMetadata?: Headers | { contentType?: string };
  ssecKey?: ArrayBuffer | ArrayBufferView | string;
}

interface LocalR2UploadedPart {
  partNumber: number;
  etag: string;
}

interface LocalR2MultipartUpload {
  readonly key: string;
  readonly uploadId: string;
  uploadPart(
    partNumber: number,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob,
    options?: { ssecKey?: ArrayBuffer | ArrayBufferView | string },
  ): Promise<LocalR2UploadedPart>;
  abort(): Promise<void>;
  complete(uploadedParts: LocalR2UploadedPart[]): Promise<LocalR2Object>;
}

function parseByteRange(
  rangeOpt: LocalR2Range | undefined,
  totalSize: number,
): { offset: number; length: number } | "unsatisfiable" | null {
  if (!rangeOpt) return null;
  if (rangeOpt instanceof Headers) {
    const header = rangeOpt.get("Range");
    if (!header || !header.startsWith("bytes=")) return null;
    const spec = header.slice("bytes=".length).trim();
    if (spec.includes(",")) return null;
    const [startStr, endStr] = spec.split("-", 2);
    if (startStr === "" && endStr) {
      const suffix = Number(endStr);
      if (!Number.isInteger(suffix) || suffix <= 0) return "unsatisfiable";
      const length = Math.min(suffix, totalSize);
      return length === 0 ? "unsatisfiable" : { offset: totalSize - length, length };
    }
    const start = Number(startStr);
    if (!Number.isInteger(start) || start < 0 || start >= totalSize) return "unsatisfiable";
    const end = endStr ? Math.min(Number(endStr), totalSize - 1) : totalSize - 1;
    if (!Number.isInteger(end) || end < start) return "unsatisfiable";
    return { offset: start, length: end - start + 1 };
  }
  if ("suffix" in rangeOpt && typeof rangeOpt.suffix === "number") {
    const length = Math.min(rangeOpt.suffix, totalSize);
    return length === 0 ? "unsatisfiable" : { offset: totalSize - length, length };
  }
  const offset = "offset" in rangeOpt && typeof rangeOpt.offset === "number" ? rangeOpt.offset : 0;
  if (offset < 0 || offset >= totalSize) return "unsatisfiable";
  const maxLen = totalSize - offset;
  const length =
    "length" in rangeOpt && typeof rangeOpt.length === "number"
      ? Math.min(rangeOpt.length, maxLen)
      : maxLen;
  return length <= 0 ? "unsatisfiable" : { offset, length };
}

function makeR2Object(
  meta: StoredObjectMeta,
  range?: { offset: number; length: number },
): LocalR2Object {
  return {
    key: meta.key,
    version: meta.etag,
    size: meta.size,
    etag: meta.etag,
    httpEtag: meta.httpEtag,
    checksums: { toJSON: () => ({}) },
    uploaded: new Date(meta.uploaded),
    httpMetadata: { contentType: meta.contentType },
    customMetadata: {},
    range,
    storageClass: "Standard",
    writeHttpMetadata(headers: Headers) {
      if (meta.contentType) headers.set("content-type", meta.contentType);
    },
  };
}

export class LocalDiskR2Bucket {
  readonly #objectsDir: string;
  readonly #multipartDir: string;

  constructor(dataDir: string) {
    this.#objectsDir = join(dataDir, "assets", "objects");
    this.#multipartDir = join(dataDir, "assets", "multipart");
    mkdirSync(this.#objectsDir, { recursive: true });
    mkdirSync(this.#multipartDir, { recursive: true });
  }

  #objectPaths(key: string): { dataPath: string; metaPath: string } {
    const id = hashKey(key);
    return {
      dataPath: join(this.#objectsDir, `${id}.bin`),
      metaPath: join(this.#objectsDir, `${id}.json`),
    };
  }

  #readMeta(key: string): StoredObjectMeta | null {
    const { metaPath } = this.#objectPaths(key);
    if (!existsSync(metaPath)) return null;
    return JSON.parse(readFileSync(metaPath, "utf8")) as StoredObjectMeta;
  }

  async head(key: string): Promise<LocalR2Object | null> {
    const meta = this.#readMeta(key);
    if (!meta) return null;
    if (meta.ssecKeySha256) {
      throw new Error("The specified object is encrypted with a customer-provided key.");
    }
    return makeR2Object(meta);
  }

  async get(key: string, options?: LocalR2GetOptions): Promise<LocalR2ObjectBody | null> {
    const meta = this.#readMeta(key);
    if (!meta) return null;
    const providedSsec = ssecKeyHash(options?.ssecKey);
    if (meta.ssecKeySha256 !== providedSsec) {
      throw new Error("Invalid or missing SSE-C customer encryption key for R2 object.");
    }
    const { dataPath } = this.#objectPaths(key);
    if (!existsSync(dataPath)) return null;
    const full = readFileSync(dataPath);

    const parsedRange = parseByteRange(options?.range, full.byteLength);
    if (parsedRange === "unsatisfiable") {
      throw new Error("The requested range is not satisfiable (416).");
    }
    const slice = parsedRange
      ? full.subarray(parsedRange.offset, parsedRange.offset + parsedRange.length)
      : full;

    const base = makeR2Object(meta, parsedRange ?? undefined);
    let used = false;
    return {
      ...base,
      get body() {
        used = true;
        return bufferToStream(slice);
      },
      get bodyUsed() {
        return used;
      },
      async arrayBuffer() {
        used = true;
        return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) as ArrayBuffer;
      },
      async bytes() {
        used = true;
        return new Uint8Array(slice);
      },
      async text() {
        used = true;
        return slice.toString("utf8");
      },
      async json<T>() {
        used = true;
        return JSON.parse(slice.toString("utf8")) as T;
      },
      async blob() {
        used = true;
        return new Blob([slice], { type: meta.contentType });
      },
    };
  }

  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
    options?: LocalR2PutOptions,
  ): Promise<LocalR2Object | null> {
    const onlyIf = options?.onlyIf;
    const ifNoneMatchStar =
      onlyIf instanceof Headers
        ? onlyIf.get("If-None-Match") === "*"
        : onlyIf && typeof onlyIf === "object" && "etagDoesNotMatch" in onlyIf && onlyIf.etagDoesNotMatch === "*";
    const { dataPath, metaPath } = this.#objectPaths(key);
    const bytes = await toBuffer(value);
    if (ifNoneMatchStar && existsSync(metaPath)) {
      return null;
    }
    const etag = createHash("md5").update(bytes).digest("hex");
    const contentType =
      (options?.httpMetadata instanceof Headers
        ? options.httpMetadata.get("content-type")
        : options?.httpMetadata?.contentType) || "application/octet-stream";
    const meta: StoredObjectMeta = {
      key,
      size: bytes.byteLength,
      etag,
      httpEtag: `"${etag}"`,
      uploaded: new Date().toISOString(),
      contentType,
      ssecKeySha256: ssecKeyHash(options?.ssecKey),
    };
    writeFileSync(dataPath, bytes);
    writeFileSync(metaPath, JSON.stringify(meta));
    return makeR2Object(meta);
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const key of list) {
      const { dataPath, metaPath } = this.#objectPaths(key);
      rmSync(dataPath, { force: true });
      rmSync(metaPath, { force: true });
    }
  }

  async createMultipartUpload(key: string, options?: LocalR2MultipartOptions): Promise<LocalR2MultipartUpload> {
    const uploadId = randomUUID();
    const dir = join(this.#multipartDir, uploadId);
    mkdirSync(dir, { recursive: true });
    const contentType =
      (options?.httpMetadata instanceof Headers
        ? options.httpMetadata.get("content-type")
        : options?.httpMetadata?.contentType) || "application/octet-stream";
    const meta: MultipartUploadMeta = {
      uploadId,
      key,
      contentType,
      ssecKeySha256: ssecKeyHash(options?.ssecKey),
    };
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
    return this.resumeMultipartUpload(key, uploadId);
  }

  resumeMultipartUpload(key: string, uploadId: string): LocalR2MultipartUpload {
    const dir = join(this.#multipartDir, uploadId);
    const metaPath = join(dir, "meta.json");
    const self = this;

    const loadUploadMeta = (): MultipartUploadMeta => {
      if (!existsSync(metaPath)) {
        throw new Error("The specified multipart upload does not exist (NoSuchUpload).");
      }
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as MultipartUploadMeta;
      if (meta.key !== key) {
        throw new Error("The specified multipart upload does not exist (NoSuchUpload).");
      }
      return meta;
    };

    return {
      key,
      uploadId,
      async uploadPart(
        partNumber: number,
        value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob,
        options?: { ssecKey?: ArrayBuffer | ArrayBufferView | string },
      ): Promise<LocalR2UploadedPart> {
        const meta = loadUploadMeta();
        const providedSsec = ssecKeyHash(options?.ssecKey);
        if (meta.ssecKeySha256 !== providedSsec) {
          throw new Error("Invalid SSE-C key for multipart part upload.");
        }
        const bytes = await toBuffer(value);
        const etag = createHash("md5").update(bytes).digest("hex");
        writeFileSync(join(dir, `part-${partNumber}.bin`), bytes);
        return { partNumber, etag };
      },
      async abort(): Promise<void> {
        rmSync(dir, { recursive: true, force: true });
      },
      async complete(uploadedParts: LocalR2UploadedPart[]): Promise<LocalR2Object> {
        const meta = loadUploadMeta();
        const sorted = [...uploadedParts].sort((a, b) => a.partNumber - b.partNumber);
        const chunks: Buffer[] = [];
        for (const part of sorted) {
          const partPath = join(dir, `part-${part.partNumber}.bin`);
          if (!existsSync(partPath)) {
            throw new Error(`Missing multipart upload part ${part.partNumber} (InvalidPart).`);
          }
          chunks.push(readFileSync(partPath));
        }
        const combined = Buffer.concat(chunks);
        const etag = `${createHash("md5").update(combined).digest("hex")}-${sorted.length}`;
        const { dataPath, metaPath: objMetaPath } = self.#objectPaths(key);
        const objMeta: StoredObjectMeta = {
          key,
          size: combined.byteLength,
          etag,
          httpEtag: `"${etag}"`,
          uploaded: new Date().toISOString(),
          contentType: meta.contentType,
          ssecKeySha256: meta.ssecKeySha256,
        };
        writeFileSync(dataPath, combined);
        writeFileSync(objMetaPath, JSON.stringify(objMeta));
        rmSync(dir, { recursive: true, force: true });
        return makeR2Object(objMeta);
      },
    };
  }
}
