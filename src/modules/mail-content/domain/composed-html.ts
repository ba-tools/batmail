import sanitizeHtml from "sanitize-html";
import { convert } from "html-to-text";

/**
 * Mail written in batmail: the composer's rich text and each
 * address's signature. What the browser sends is never trusted: the server
 * keeps only the formatting the editor offers, and derives the plain-text
 * alternative itself.
 */

/** The editor's formatting, and nothing else. */
const COMPOSED: sanitizeHtml.IOptions = {
  allowedTags: ["p", "br", "div", "span", "strong", "b", "em", "i", "u", "s", "a", "ul", "ol", "li", "blockquote", "code"],
  allowedAttributes: { a: ["href", "target", "rel"] },
  allowedSchemes: ["http", "https", "mailto"],
  allowedSchemesAppliedToAttributes: ["href"],
  allowProtocolRelative: false,
  disallowedTagsMode: "discard",
  // Links open outside the reader's mail and pass on nothing.
  transformTags: {
    a: (tagName, attributes): sanitizeHtml.Tag =>
      /^(https?:\/\/|mailto:)/i.test(attributes.href?.trim() ?? "")
        ? { tagName, attribs: { href: attributes.href, target: "_blank", rel: "noopener noreferrer" } }
        : // Not a link: its words stay as text.
          { tagName: "span", attribs: {} },
  },
};

export const MAX_COMPOSED_HTML = 2_000_000;
export const MAX_SIGNATURE_HTML = 20_000;

export function sanitizeComposedHtml(html: string): string {
  return sanitizeHtml(html.slice(0, MAX_COMPOSED_HTML), COMPOSED).trim();
}

/** True when the HTML holds no words (an empty paragraph, a lone break). */
export function isBlankHtml(html: string | null | undefined): boolean {
  if (!html) return true;
  return sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} }).replace(/&nbsp;|\s/g, "") === "";
}

/** The plain-text alternative, as a careful plain-text mail client writes it. */
export function composedHtmlToText(html: string): string {
  try {
    return toText(html);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    // Nested too deep for the converter, which walks the tree recursively:
    // keep the words and the paragraphs, lose the rest of the layout.
    return toText(sanitizeHtml(html, FLAT));
  }
}

/** Every block becomes a paragraph; the parser closes an open one at the next, so nothing nests. */
const FLAT: sanitizeHtml.IOptions = {
  allowedTags: ["p", "br"],
  allowedAttributes: {},
  transformTags: Object.fromEntries(["div", "blockquote", "li", "ul", "ol"].map((tag) => [tag, "p"])),
};

function toText(html: string): string {
  return convert(html, {
    wordwrap: 78,
    preserveNewlines: false,
    selectors: [
      { selector: "a", options: { hideLinkHrefIfSameAsText: true, linkBrackets: ["<", ">"] } },
      { selector: "ul", options: { itemPrefix: " * " } },
      { selector: "p", options: { leadingLineBreaks: 1, trailingLineBreaks: 1 } },
      { selector: "img", format: "skip" },
    ],
  })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export { textToComposedHtml } from "@/modules/mail-content/domain/plain-text-html";

/**
 * The body as sent: the written part, then the signature under the usual
 * "-- " line (RFC 3676 §4.3), in both forms.
 */
export function withSignature(
  body: { html: string; text: string },
  signatureHtml: string | null | undefined,
): { html: string; text: string } {
  if (isBlankHtml(signatureHtml)) return body;
  const signature = sanitizeComposedHtml(signatureHtml!);
  return {
    html: `${body.html}<div class="batmail-signature">-- <br>${signature}</div>`,
    text: `${body.text}\n\n-- \n${composedHtmlToText(signature)}`,
  };
}
