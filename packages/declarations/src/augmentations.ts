/** `declare module "x" { … }`, as the bundler writes it. */
const AUGMENTATION = /^declare module ["']([^"']+)["'] \{\n([^]*?)^\}\n/gm;
/** An interface in one, with its members. */
const ADDED = /^  interface (\w+).*\{\n([^]*?)^  \}$/gm;

/**
 * `types`, a file that packages were bundled into, with what one of them adds to the interfaces of
 * another put into these interfaces. `declare module "@tanstack/router-core" { interface … }` says
 * nothing where there is no such package any more, only its types in the same file.
 */
export function mergeAugmentations(types: string, isOutside: (specifier: string) => boolean): string {
  const added: Array<{ name: string; members: string }> = [];
  const rest = types.replace(AUGMENTATION, (whole, specifier: string, body: string) => {
    if (isOutside(specifier)) return whole;
    for (const [, name, members] of body.matchAll(ADDED)) added.push({ name: name!, members: members!.replace(/^  /gm, "") });
    return "";
  });
  return added.reduce((merged, { name, members }) => {
    const declaration = new RegExp(`^((?:export )?(?:declare )?(?:interface|(?:abstract )?class) ${nameIn(merged, name)}\\b(?!\\$).*\\{)(\\}?)$`, "m");
    // One that nothing uses has been left out.
    return merged.replace(declaration, (_line, head: string, end: string) => `${head}\n${named(merged, members)}${end}`);
  }, rest);
}

/** The bundler renames a type of the package that is added to, as `Location$1`, but not where that package's own names are used without an import. */
function named(types: string, members: string): string {
  return members.replace(/(?<![\w$.'"])[A-Z]\w*(?![\w$'"]|\??:)/g, (name) => nameIn(types, name));
}

function nameIn(types: string, name: string): string {
  const declared = (as: string) => new RegExp(`^(?:export )?(?:declare )?(?:interface|type|(?:abstract )?class) ${as.replace("$", "\\$")}(?![\\w$])`, "m").test(types);
  return !declared(name) && declared(`${name}$1`) ? `${name}$1` : name;
}
