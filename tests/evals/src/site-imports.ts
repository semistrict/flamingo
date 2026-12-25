/** `import x from "pkg"`, `import "pkg"`, `export … from "pkg"` and `import("pkg")`. */
const IMPORT = /\b(?:from|import)\s*\(?\s*["']([^"'\n]+)["']/g;

/**
 * The packages that a site's files import, by specifier: not the site's own files, nor types, which
 * no page loads. A `<script>` from another server counts, by its address.
 */
export function packagesImportedBy(sources: Iterable<string>): Set<string> {
  const packages = new Set<string>();
  for (const source of sources) {
    const code = source.replace(/\bimport\s+type\b[^;\n]*/g, "");
    for (const [, specifier] of code.matchAll(IMPORT)) {
      if (!/^[./]/.test(specifier!)) packages.add(specifier!);
    }
    for (const [, address] of code.matchAll(/<script\b[^>]*\bsrc=["'](https?:[^"']+)["']/g)) packages.add(address!);
  }
  return packages;
}
