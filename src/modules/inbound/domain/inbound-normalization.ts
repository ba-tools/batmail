export function normalizeMailboxAddress(address: string): string | null {
  const match = address.match(/<([^<>]+)>/);
  const candidate = (match?.[1] ?? address).trim().toLowerCase();
  return candidate.includes("@") ? candidate : null;
}

export function parseReferenceHeader(value: string | null): string[] {
  if (!value) return [];
  const matches = value.match(/<[^<>]+>/g);
  return matches ? [...new Set(matches)] : [];
}

/** "Name <address>", or a bare address, as a recipient is stored: the name on its own. */
export function splitMailbox(value: string) {
  const named = value.match(/^([\s\S]*)<([^<>]+)>\s*$/);
  const address = (named?.[2] ?? value).trim();
  if (!address.includes("@")) return null;
  const name = named?.[1].trim() ?? "";
  const displayName = /^"[\s\S]*"$/.test(name) ? name.slice(1, -1).replace(/\\([\s\S])/g, "$1") : name;
  return { address, normalizedAddress: address.toLowerCase(), displayName: displayName.trim() || null };
}
