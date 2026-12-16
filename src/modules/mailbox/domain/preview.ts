/** A short one-line preview of a text body for lists. Never a full body. */
export function textPreview(text: string | null, length = 160): string | null {
  if (!text) return null;
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return null;
  return collapsed.length > length
    ? `${collapsed.slice(0, length - 1).trimEnd()}…`
    : collapsed;
}
