// The mail-content module's public surface: other modules import only from here.
export { MAX_SIGNATURE_HTML, composedHtmlToText, isBlankHtml, sanitizeComposedHtml, withSignature } from "./domain/composed-html";
export { sanitizeEmailHtml } from "./domain/sanitize-email-html";
export { textToComposedHtml } from "./domain/plain-text-html";
