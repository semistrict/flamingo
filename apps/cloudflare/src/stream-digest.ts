/**
 * Pass `body` through unchanged while computing the SHA-256 of its bytes (`crypto.DigestStream`, so
 * nothing is buffered). `sha256` (hex) resolves once the whole body has passed through; it never
 * resolves for a body that was not read to its end, so await it only after the body was consumed
 * successfully.
 */
export function sha256WhilePassing(body: ReadableStream<Uint8Array>): { body: ReadableStream<Uint8Array>; sha256: Promise<string> } {
  // The runtime's `crypto` (the DOM library's `Crypto` type, which the build also sees, lacks it).
  const digest = new (crypto as Crypto & { DigestStream: typeof DigestStream }).DigestStream("SHA-256");
  const writer = digest.getWriter();
  const sha256 = digest.digest.then(hex);
  // Handled here too, so a body that failed midway never leaves a rejection unhandled.
  sha256.catch(() => undefined);
  const passed = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk, controller) {
        await writer.write(chunk);
        controller.enqueue(chunk);
      },
      async flush() {
        await writer.close();
      },
    }),
  );
  return { body: passed, sha256 };
}

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
