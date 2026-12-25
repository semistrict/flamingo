/** File-extension MIME lookup shared by CLI page uploads and server-side sync. */

export interface MimeInfo {
  type: string;
  text: boolean;
}

const MIME_BY_EXT: Record<string, MimeInfo> = {
  ".html": { type: "text/html; charset=utf-8", text: true },
  ".htm": { type: "text/html; charset=utf-8", text: true },
  ".js": { type: "application/javascript; charset=utf-8", text: true },
  ".mjs": { type: "application/javascript; charset=utf-8", text: true },
  ".cjs": { type: "application/javascript; charset=utf-8", text: true },
  ".css": { type: "text/css; charset=utf-8", text: true },
  ".json": { type: "application/json; charset=utf-8", text: true },
  ".map": { type: "application/json; charset=utf-8", text: true },
  ".webmanifest": { type: "application/manifest+json; charset=utf-8", text: true },
  ".svg": { type: "image/svg+xml", text: true },
  ".txt": { type: "text/plain; charset=utf-8", text: true },
  ".md": { type: "text/markdown; charset=utf-8", text: true },
  ".csv": { type: "text/csv; charset=utf-8", text: true },
  ".xml": { type: "application/xml; charset=utf-8", text: true },
  ".yaml": { type: "application/yaml; charset=utf-8", text: true },
  ".yml": { type: "application/yaml; charset=utf-8", text: true },
  ".png": { type: "image/png", text: false },
  ".jpg": { type: "image/jpeg", text: false },
  ".jpeg": { type: "image/jpeg", text: false },
  ".webp": { type: "image/webp", text: false },
  ".avif": { type: "image/avif", text: false },
  ".gif": { type: "image/gif", text: false },
  ".ico": { type: "image/x-icon", text: false },
  ".woff2": { type: "font/woff2", text: false },
  ".woff": { type: "font/woff", text: false },
  ".ttf": { type: "font/ttf", text: false },
  ".otf": { type: "font/otf", text: false },
  ".wasm": { type: "application/wasm", text: false },
  ".pdf": { type: "application/pdf", text: false },
  ".mp3": { type: "audio/mpeg", text: false },
  ".mp4": { type: "video/mp4", text: false },
  ".webm": { type: "video/webm", text: false },
  ".glb": { type: "model/gltf-binary", text: false },
  ".zip": { type: "application/zip", text: false },
};

export function inferMime(filename: string): MimeInfo {
  const slash = Math.max(filename.lastIndexOf("/"), filename.lastIndexOf("\\"));
  const base = slash >= 0 ? filename.slice(slash + 1) : filename;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : "";
  return MIME_BY_EXT[ext] ?? { type: "application/octet-stream", text: false };
}
