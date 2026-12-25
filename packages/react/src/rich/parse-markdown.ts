import { Marked } from "marked";

/**
 * Tags shown as text. A parser takes what follows most of these for a part of them: `use a <script> tag`
 * would lose the rest of the line. GitHub's Markdown shows them as text, too
 * (https://github.github.com/gfm/#disallowed-raw-html-extension-). And for a `<base>`, browsers log that
 * the page's security policy forbids it, though it is in another document.
 */
const TAGS_AS_TEXT = /<(?=\/?(?:base|title|textarea|style|xmp|iframe|noembed|noframes|script|plaintext)\b)/gi;

const marked = new Marked({
  gfm: true,
  async: false,
  renderer: {
    // `\@ada` is not someone's name: the comment keeps inline rules from seeing the two as one text.
    text(token) {
      return token.type === "escape" ? `${escapeHtml(token.text)}<!---->` : false;
    },
  },
});

/**
 * Markdown as a tree of elements, among them any HTML that is written in it. It is in a document of
 * its own, which runs and loads nothing: only what `allowed-html.ts` lets through gets out of it. The
 * browser's parser closes what was left open, also when Markdown is between two tags.
 */
export function parseMarkdown(text: string, breaks: boolean): HTMLElement {
  const html = (marked.parse(text, { breaks }) as string).replace(TAGS_AS_TEXT, "&lt;");
  // With its body begun, text cannot put a <frameset> in the body's place.
  return new DOMParser().parseFromString(`<!doctype html><body>${html.trimEnd()}`, "text/html").body;
}

const escapeHtml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
