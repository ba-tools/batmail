/** `attachment; filename="..."; filename*=UTF-8''...` with a safe ASCII fallback. */
export function attachmentDisposition(filename: string): string {
  const fallback =
    filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_").trim() || "attachment";
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
