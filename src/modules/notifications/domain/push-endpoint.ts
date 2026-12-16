import dns from "node:dns";
import https from "node:https";
import net from "node:net";

/**
 * Push services browsers actually use. A subscription pointing
 * anywhere else is refused, so a crafted subscription can't make the worker
 * send requests into the server's own network.
 */
export const PUSH_SERVICE_HOSTS = [
  "fcm.googleapis.com", // Chrome, Edge on Android, Opera, Brave, Samsung Internet
  "android.googleapis.com",
  "updates.push.services.mozilla.com", // Firefox
  "push.services.mozilla.com",
  "web.push.apple.com", // Safari on macOS, iOS and iPadOS
  "push.apple.com",
  "notify.windows.com", // Edge on Windows (wns2-*.notify.windows.com)
] as const;

function allowedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return PUSH_SERVICE_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

/** True only for an https URL on a known push service, by name, on port 443. */
export function isAllowedPushEndpoint(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.port !== "" && url.port !== "443") return false;
  // No IP literals in any form (IPv4, IPv6, or numbers the URL parser turns
  // into an IPv4 address).
  const bare = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(bare) !== 0) return false;
  return allowedHost(url.hostname);
}

// Separate lists: a BlockList also checks IPv4 addresses against its IPv6
// rules (as ::ffff:a.b.c.d), so one shared list would refuse every IPv4
// address once the IPv4-mapped range is in it.
const blockedV4 = new net.BlockList();
const blockedV6 = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blockedV4.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96], // IPv4-mapped, in any spelling: never a push service
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blockedV6.addSubnet(address, prefix, "ipv6");
}

/** False for loopback, private, link-local, reserved and mapped addresses. */
export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blockedV4.check(address, "ipv4");
  if (family === 6) return !blockedV6.check(address, "ipv6");
  return false;
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number,
) => void;

/**
 * Resolves a push service's name and refuses any non-public address, at the
 * moment of connecting, so a name that resolves into the server's network
 * (or is rebound to it) is never contacted.
 */
export function publicOnlyLookup(
  hostname: string,
  options: dns.LookupOptions,
  callback: LookupCallback,
) {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, []);
    const usable = (addresses as dns.LookupAddress[]).filter((entry) => isPublicAddress(entry.address));
    if (usable.length === 0) {
      const refused = Object.assign(new Error("Push service resolved to a non-public address"), {
        code: "ENOTPUBLIC",
      });
      return callback(refused, []);
    }
    if (options.all) return callback(null, usable);
    return callback(null, usable[0].address, usable[0].family);
  });
}

/** A connection pool for one push send: public addresses only. */
export function createPushAgent(): https.Agent {
  return new https.Agent({ keepAlive: false, lookup: publicOnlyLookup as never });
}
