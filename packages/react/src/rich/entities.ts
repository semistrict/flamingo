const ENTITY = /&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z][a-z\d]*);/gi;

let decoder: HTMLTextAreaElement | null = null;

/** `text` with `&amp;`, `&#8211;` and the like as the characters they stand for. */
export function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(ENTITY, (entity) => {
    decoder ??= document.createElement("textarea");
    // One entity, and nothing else, ever gets here: the pattern has no room for a tag.
    decoder.innerHTML = entity;
    return decoder.value;
  });
}
