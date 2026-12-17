/** The Postgres channel every live update goes through. */
export const LIVE_CHANNEL = "batmail_live";

/**
 * What changed, never how: a topic tells the browser what to refetch.
 * The database triggers publish "mailbox" for every mailbox change.
 */
export const LIVE_TOPICS = ["mailbox", "drafts", "settings", "health"] as const;
export type LiveTopic = (typeof LIVE_TOPICS)[number];

export function isLiveTopic(value: string): value is LiveTopic {
  return (LIVE_TOPICS as readonly string[]).includes(value);
}

/** Server-sent events: the keepalive interval and the browser's retry delay. */
export const KEEPALIVE_MS = 25_000;
export const RETRY_MS = 3_000;
