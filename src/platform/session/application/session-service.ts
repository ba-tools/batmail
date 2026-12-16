import { accessKeyFingerprint, accessKeyMatches } from "../domain/access-key";
import { SignInRateLimiter } from "../domain/rate-limit";
import {
  checkSession,
  SESSION_LIFETIME_MS,
  type StoredSession,
} from "../domain/session-policy";
import {
  hashSessionToken,
  isWellFormedSessionToken,
  newCsrfToken,
  newSessionToken,
} from "../domain/session-token";

export type SessionRecord = StoredSession & {
  deviceLabel: string;
  createdAt: Date;
};

/** Where sessions are kept. Only token hashes are ever stored. */
export interface SessionStore {
  create(input: {
    tokenHash: string;
    accessKeyFingerprint: string;
    deviceLabel: string;
    now: Date;
    expiresAt: Date;
  }): Promise<SessionRecord>;
  findByTokenHash(tokenHash: string): Promise<SessionRecord | null>;
  touch(id: string, lastSeenAt: Date, expiresAt: Date): Promise<void>;
  revoke(id: string, now: Date): Promise<void>;
  revokeAllExcept(id: string, now: Date): Promise<number>;
  /** Ends every session made with another access key. */
  revokeOtherKeys(accessKeyFingerprint: string, now: Date): Promise<number>;
  listActive(now: Date): Promise<SessionRecord[]>;
}

export type SignInResult =
  | { ok: true; token: string; csrfToken: string; session: SessionRecord }
  | { ok: false; reason: "wrong-key" }
  | { ok: false; reason: "rate-limited"; retryAfterMs: number };

export type SessionServiceOptions = {
  store: SessionStore;
  accessKey: () => string;
  limiter?: SignInRateLimiter;
  now?: () => Date;
};

export class SessionService {
  private readonly store: SessionStore;
  private readonly accessKey: () => string;
  private readonly limiter: SignInRateLimiter;
  private readonly now: () => Date;

  constructor(options: SessionServiceOptions) {
    this.store = options.store;
    this.accessKey = options.accessKey;
    this.limiter = options.limiter ?? new SignInRateLimiter();
    this.now = options.now ?? (() => new Date());
  }

  private fingerprint() {
    return accessKeyFingerprint(this.accessKey());
  }

  /** Signs a browser in with the pasted access key. */
  async signIn(input: { accessKey: string; client: string; deviceLabel: string }): Promise<SignInResult> {
    const now = this.now();
    const decision = this.limiter.check(input.client, now.getTime());
    if (!decision.allowed) return { ok: false, reason: "rate-limited", retryAfterMs: decision.retryAfterMs };
    if (!accessKeyMatches(input.accessKey, this.accessKey())) {
      this.limiter.recordFailure(input.client, now.getTime());
      return { ok: false, reason: "wrong-key" };
    }
    this.limiter.reset(input.client);
    const token = newSessionToken();
    const session = await this.store.create({
      tokenHash: hashSessionToken(token),
      accessKeyFingerprint: this.fingerprint(),
      deviceLabel: input.deviceLabel.slice(0, 80),
      now,
      expiresAt: new Date(now.getTime() + SESSION_LIFETIME_MS),
    });
    return { ok: true, token, csrfToken: newCsrfToken(), session };
  }

  /** The signed-in session for a cookie value, sliding its expiry; or null. */
  async resolve(token: string | null | undefined): Promise<SessionRecord | null> {
    if (!isWellFormedSessionToken(token)) return null;
    const session = await this.store.findByTokenHash(hashSessionToken(token));
    if (!session) return null;
    const now = this.now();
    const check = checkSession(session, this.fingerprint(), now);
    if (!check.valid) {
      if (check.reason === "key-changed" && !session.revokedAt) await this.store.revoke(session.id, now);
      return null;
    }
    if (check.touch) {
      await this.store.touch(session.id, check.touch.lastSeenAt, check.touch.expiresAt);
      return { ...session, ...check.touch };
    }
    return session;
  }

  async signOut(token: string | null | undefined) {
    const session = await this.resolve(token);
    if (session) await this.store.revoke(session.id, this.now());
  }

  /** Signs out every other browser; this one stays signed in. */
  async signOutOthers(sessionId: string) {
    return this.store.revokeAllExcept(sessionId, this.now());
  }

  /** Signs out one other browser by its session id; false when it isn't signed in. */
  async signOutSession(sessionId: string) {
    const now = this.now();
    const active = await this.store.listActive(now);
    if (!active.some((session) => session.id === sessionId)) return false;
    await this.store.revoke(sessionId, now);
    return true;
  }

  /** At startup: a changed ACCESS_KEY ends every session made with the old one. */
  async endSessionsOfOldKeys() {
    return this.store.revokeOtherKeys(this.fingerprint(), this.now());
  }

  async listSessions() {
    return this.store.listActive(this.now());
  }
}
