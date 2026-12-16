/** A session lasts 30 days from its last use. */
export const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/** Last-seen and expiry are written at most this often per session. */
export const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

export type StoredSession = {
  id: string;
  accessKeyFingerprint: string;
  lastSeenAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
};

export type SessionCheck =
  | { valid: false; reason: "revoked" | "expired" | "key-changed" }
  | { valid: true; touch: { lastSeenAt: Date; expiresAt: Date } | null };

/**
 * Whether a stored session still signs its browser in, and whether this use
 * should slide its expiry forward.
 */
export function checkSession(
  session: StoredSession,
  currentFingerprint: string,
  now: Date,
): SessionCheck {
  if (session.revokedAt) return { valid: false, reason: "revoked" };
  if (session.expiresAt.getTime() <= now.getTime()) return { valid: false, reason: "expired" };
  if (session.accessKeyFingerprint !== currentFingerprint) {
    return { valid: false, reason: "key-changed" };
  }
  const due = now.getTime() - session.lastSeenAt.getTime() >= SESSION_TOUCH_INTERVAL_MS;
  return {
    valid: true,
    touch: due
      ? { lastSeenAt: now, expiresAt: new Date(now.getTime() + SESSION_LIFETIME_MS) }
      : null,
  };
}

/** A short label for the sessions list, from the browser's User-Agent. */
export function deviceLabelFrom(userAgent: string | null | undefined): string {
  const agent = userAgent ?? "";
  const browser =
    /Edg\//.test(agent) ? "Edge"
    : /Firefox\//.test(agent) ? "Firefox"
    : /Chrome\//.test(agent) ? "Chrome"
    : /Safari\//.test(agent) ? "Safari"
    : null;
  const system =
    /iPhone|iPad/.test(agent) ? "iOS"
    : /Android/.test(agent) ? "Android"
    : /Mac OS X/.test(agent) ? "macOS"
    : /Windows/.test(agent) ? "Windows"
    : /Linux/.test(agent) ? "Linux"
    : null;
  if (browser && system) return `${browser} on ${system}`;
  return (browser ?? system ?? (agent.slice(0, 80) || "Unknown device")).slice(0, 80);
}
