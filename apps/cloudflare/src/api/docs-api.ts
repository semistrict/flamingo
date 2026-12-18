import { FlamingoError } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { getEmbeddedDoc } from "../docs-bundle.ts";

const DOCS_PATTERN = new URLPattern({ pathname: "/docs/:slug" });

export async function handleDocsRequest(request: Request, _env: Env, url: URL): Promise<Response | null> {
  // Agent-first Markdown documentation (/llms.txt & /docs/:slug.md)
  // Browser HTML requests to /docs and /docs/:slug fall through to TanStack Start.
  if (url.pathname === "/install.sh" && request.method === "GET") {
    throw new FlamingoError("NOT_FOUND", "The Flamingo shell installer has been retired.", {
      hint: "Run 'npx @semistrict/flamingo --help' with Node.js 22 or newer.",
    });
  }
  if (url.pathname === "/llms.txt" && request.method === "GET") {
    return new Response(getEmbeddedDoc("llms"), {
      headers: { "Content-Type": "text/markdown; charset=utf-8" },
    });
  }
  if (url.pathname === "/" && request.method === "GET") {
    const accept = request.headers.get("Accept") ?? "";
    const userAgent = request.headers.get("User-Agent") ?? "";
    const wantsMarkdown =
      !accept.includes("text/html") &&
      (accept.includes("text/markdown") || /^(?:curl|wget|httpie)\//i.test(userAgent));
    if (wantsMarkdown) {
      return new Response(getEmbeddedDoc("llms"), {
        headers: {
          "Content-Type": "text/markdown; charset=utf-8",
          Vary: "Accept, User-Agent",
        },
      });
    }
  }
  const docMatch = DOCS_PATTERN.exec(url);
  if (docMatch && request.method === "GET") {
    const slug = docMatch.pathname.groups.slug ?? "";
    const accept = request.headers.get("Accept") ?? "";
    const wantsRawMarkdown =
      slug.endsWith(".md") ||
      (accept.includes("text/markdown") && !accept.includes("text/html"));
    if (wantsRawMarkdown) {
      return new Response(getEmbeddedDoc(slug), {
        headers: { "Content-Type": "text/markdown; charset=utf-8" },
      });
    }
  }
  return null;
}
