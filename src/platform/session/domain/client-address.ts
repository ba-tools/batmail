// Which address a request came from, for the sign-in rate limit.
//
// The web server (scripts/start-web.mjs) puts the address of the machine
// that opened the connection in PEER_HEADER, replacing any copy a client
// sent. Each reverse proxy in front adds the address it saw to the end of
// X-Forwarded-For. TRUSTED_PROXIES says how many of those proxies are ours:
// the client is the address that many steps back from the peer. Anything
// further left was written by the client and is never believed.
//
//   no proxy                     TRUSTED_PROXIES=0  (the default)
//   Cloudflare Tunnel            TRUSTED_PROXIES=1
//   Caddy or nginx in front      TRUSTED_PROXIES=1
//   Caddy behind Cloudflare      TRUSTED_PROXIES=2

export const PEER_HEADER = "x-batmail-peer";
export const MAX_TRUSTED_PROXIES = 10;

/** TRUSTED_PROXIES as a hop count; anything else counts as none. */
export function trustedProxyCount(value: string | undefined) {
  const trimmed = (value ?? "").trim();
  if (!/^\d{1,2}$/.test(trimmed)) return 0;
  return Math.min(Number(trimmed), MAX_TRUSTED_PROXIES);
}

export function resolveClientAddress(input: {
  peer: string | null;
  forwardedFor: string | null;
  trustedProxies: number;
}) {
  const forwarded = (input.forwardedFor ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const peer = input.peer?.trim();
  // Without the web server's own header (the development server), the last
  // forwarded address stands in for the peer.
  const chain = peer ? [...forwarded, peer] : forwarded;
  if (chain.length === 0) return "direct";
  const index = chain.length - 1 - input.trustedProxies;
  // Fewer addresses than proxies: the request skipped a proxy, so the
  // nearest address is the only one known.
  return index >= 0 ? chain[index]! : chain.at(-1)!;
}
