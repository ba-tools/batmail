/**
 * Plain text a person typed, as composer HTML (older drafts, API drafts):
 * blank lines start paragraphs, single line breaks stay. Safe in the browser
 * and on the server.
 */
export function textToComposedHtml(text: string): string {
  if (!text) return "";
  const escaped = text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
  return escaped
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${paragraph.replaceAll("\n", "<br>")}</p>`)
    .join("");
}
