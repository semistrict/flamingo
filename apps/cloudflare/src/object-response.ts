import type { AssetStore, StoredObjectRead } from "@flamingo/core";
import type { StoredObjectRef } from "@flamingo/protocol";

/**
 * Serve a stored object for a `GET` or `HEAD` request, honouring its `Range` header (one range:
 * `206 Partial Content`) and conditional headers (`If-None-Match` / `If-Modified-Since`:
 * `304 Not Modified`; `If-Match` / `If-Unmodified-Since`: `412 Precondition Failed`), with the
 * object's `ETag` and `Last-Modified`. The same for every object, whatever key it is stored under.
 * Returns `null` when the object does not exist.
 */
export async function serveStoredObject(
  store: AssetStore,
  ref: StoredObjectRef,
  request: Request,
  headers: Headers,
): Promise<Response | null> {
  const read = await store.get(ref, {
    onlyIf: request.headers,
    ...(request.method === "GET" ? { range: request.headers } : {}),
  });
  return read ? storedObjectResponse(read, request, headers) : null;
}

function storedObjectResponse(read: StoredObjectRead, request: Request, headers: Headers): Response {
  headers.set("ETag", read.httpEtag);
  headers.set("Last-Modified", read.uploaded.toUTCString());
  headers.set("Accept-Ranges", "bytes");
  if (!read.body) {
    const revalidating = request.headers.has("If-None-Match") || request.headers.has("If-Modified-Since");
    return new Response(null, { status: revalidating ? 304 : 412, headers });
  }
  let body: ReadableStream | null = read.body;
  if (request.method === "HEAD") {
    void body.cancel();
    body = null;
  }
  if (read.range) {
    const { offset, length } = read.range;
    headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${read.sizeBytes}`);
    headers.set("Content-Length", String(length));
    return new Response(body, { status: 206, headers });
  }
  headers.set("Content-Length", String(read.sizeBytes));
  return new Response(body, { status: 200, headers });
}
