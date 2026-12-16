/**
 * How remote content (pictures and other files a message loads from the
 * internet) in received mail is shown by default. "block": only when the
 * reader loads it, or the sender is trusted. "load": at once. Spam never
 * loads it, whatever the setting.
 */
export const REMOTE_CONTENT_DEFAULTS = ["block", "load"] as const;
export type RemoteContentDefault = (typeof REMOTE_CONTENT_DEFAULTS)[number];

export type PrivacySettings = { remoteContent: RemoteContentDefault };

export const DEFAULT_PRIVACY_SETTINGS: PrivacySettings = { remoteContent: "block" };
