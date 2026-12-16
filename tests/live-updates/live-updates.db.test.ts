/**
 * Live updates over LISTEN/NOTIFY: a publish reaches every subscriber, a
 * rolled-back one reaches nobody, and a listener whose connection is cut (as
 * by a database restart) reconnects and asks its subscribers to refetch.
 */
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { LIVE_CHANNEL, LiveListener, type LiveTopic } from "@/platform/live-updates";

let owner: pg.Client;
const listeners: LiveListener[] = [];

beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await owner.connect();
});

afterEach(async () => {
  await Promise.all(listeners.splice(0).map((listener) => listener.stop()));
});

afterAll(async () => {
  await owner.end();
});

function listen() {
  // The web app listens with its own login.
  const listener = new LiveListener({ connectionString: process.env.WEB_LOGIN_DATABASE_URL!, initialBackoffMs: 50 });
  listeners.push(listener);
  const received: Array<LiveTopic | null> = [];
  listener.subscribe((topic) => received.push(topic));
  return { listener, received };
}

const publish = (topic: string) => owner.query("SELECT pg_notify($1, $2)", [LIVE_CHANNEL, topic]);

describe("live updates", () => {
  it("a publish reaches every subscriber", async () => {
    const first = listen();
    const second = listen();
    await vi.waitFor(() => expect(first.listener.connected && second.listener.connected).toBe(true));
    await publish("mailbox");
    await publish("not-a-topic");
    await publish("drafts");
    await vi.waitFor(() => expect(first.received).toEqual(["mailbox", "drafts"]));
    await vi.waitFor(() => expect(second.received).toEqual(["mailbox", "drafts"]));
  });

  it("a rolled-back change publishes nothing", async () => {
    const { listener, received } = listen();
    await vi.waitFor(() => expect(listener.connected).toBe(true));
    await owner.query("BEGIN");
    await publish("settings");
    await owner.query("ROLLBACK");
    await publish("mailbox");
    await vi.waitFor(() => expect(received).toEqual(["mailbox"]));
  });

  it("reconnects after the database drops it, and asks for a refetch", async () => {
    const { listener, received } = listen();
    await vi.waitFor(() => expect(listener.connected).toBe(true));
    const cut = await owner.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE usename = 'batmail_web' AND datname = current_database() AND pid <> pg_backend_pid()`,
    );
    expect(cut.rowCount).toBeGreaterThan(0);
    await vi.waitFor(() => expect(received).toContain(null), { timeout: 10_000 });
    await vi.waitFor(() => expect(listener.connected).toBe(true));
    await publish("mailbox");
    await vi.waitFor(() => expect(received.at(-1)).toBe("mailbox"));
  });
});
