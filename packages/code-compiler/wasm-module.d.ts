/** A wasm module imported for Workers (`@cloudflare/vite-plugin`): compiled, ready to instantiate. */
declare module "*.wasm?module" {
  const wasm: WebAssembly.Module;
  export default wasm;
}

/** A file's text, imported as a string (Vite's `?raw`). */
declare module "*?raw" {
  const text: string;
  export default text;
}
