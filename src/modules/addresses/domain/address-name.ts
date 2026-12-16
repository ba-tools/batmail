/** The part of an address before the @: letters and numbers at both ends. */
export const ADDRESS_NAME = /^[a-z0-9](?:[a-z0-9._+-]*[a-z0-9])?$/i;
export const MAX_ADDRESS_NAME = 64;

/**
 * The name typed for an address on `domain`, lower case, or null when it
 * can't be one. The whole address is taken too, when it is on that domain.
 */
export function addressName(typed: string, domain: string): string | null {
  const value = typed.trim().toLowerCase();
  const ending = `@${domain.toLowerCase()}`;
  const name = value.endsWith(ending) ? value.slice(0, -ending.length) : value;
  return name.length <= MAX_ADDRESS_NAME && ADDRESS_NAME.test(name) ? name : null;
}
