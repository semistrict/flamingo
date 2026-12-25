/** IDs of outside APIs (`apis/<id>.jsonc`), kept free of schema code so browser bundles can import them cheaply. */

export const API_ID_RE = /^(?!\.{1,2}$)[a-zA-Z0-9._-]{1,128}$/;

export function isValidApiId(id: string): boolean {
  return API_ID_RE.test(id) && !id.includes("..");
}
