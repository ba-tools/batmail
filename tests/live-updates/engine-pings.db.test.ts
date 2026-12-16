/**
 * The mail engine's live pings: filing a received copy, moving one, and a
 * send's acceptance each tell open pages "mailbox", and nothing else: no
 * id, address or subject. Only committed work pings. Runs on the throwaway
 * loopback Postgres of the guarded migration validation, writing as the
 * worker's own login.
 */
import crypto from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LIVE_CHANNEL } from "@/platform/live-updates";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (
  process.env.BATMAIL_DB_TESTS !== "1" ||
  !/^postgres(ql)?:\/\/[^@]+@(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(databaseUrl)
) {
  throw new Error("Database suites run only on a throwaway loopback database");
}

let owner: pg.Client;
let worker: pg.Client;
let listener: pg.Client;
const pings: string[] = [];
let accountId = "";

beforeAll(async () => {
  owner = new pg.Client({ connectionString: databaseUrl });
  worker = new pg.Client({ connectionString: process.env.WORKER_DATABASE_URL });
  listener = new pg.Client({ connectionString: process.env.WEB_LOGIN_DATABASE_URL });
  await Promise.all([owner.connect(), worker.connect(), listener.connect()]);
  listener.on("notification", (message) => {
    if (message.channel === LIVE_CHANNEL) pings.push(message.payload ?? "");
  });
  await listener.query(`LISTEN ${LIVE_CHANNEL}`);
  const run = crypto.randomBytes(4).toString("hex");
  const domain = await owner.query<{ id: string }>(
    "INSERT INTO domains (id, name) VALUES (gen_random_uuid(), $1) RETURNING id",
    [`${run}.pings.example`],
  );
  const account = await owner.query<{ id: string }>(
    "INSERT INTO accounts (id, domain_id, email_address) VALUES (gen_random_uuid(), $1, $2) RETURNING id",
    [domain.rows[0].id, `hello@${run}.pings.example`],
  );
  accountId = account.rows[0].id;
});

afterAll(async () => {
  await Promise.all([owner.end(), worker.end(), listener.end()]);
});

async function message(direction: "INBOUND" | "OUTBOUND") {
  const thread = await owner.query<{ id: string }>("INSERT INTO threads (id) VALUES (gen_random_uuid()) RETURNING id");
  const created = await owner.query<{ id: string }>(
    `INSERT INTO messages (id, thread_id, direction, status, ready_at, from_address, subject, sending_account_id, provider)
     VALUES (gen_random_uuid(), $1, $2, 'READY', now(), 'ada@example.net', 'Private subject', $3, 'resend') RETURNING id`,
    [thread.rows[0].id, direction, direction === "OUTBOUND" ? accountId : null],
  );
  return created.rows[0].id;
}

/** Waits for the pings a step causes, then checks no other arrived. */
async function pingsFrom(step: () => Promise<unknown>) {
  pings.splice(0);
  await step();
  // A marker sent after the step arrives after any ping it caused.
  const marker = `marker-${crypto.randomUUID()}`;
  await owner.query("SELECT pg_notify($1, $2)", [LIVE_CHANNEL, marker]);
  await vi.waitFor(() => expect(pings).toContain(marker));
  return pings.filter((ping) => ping !== marker);
}

describe("engine live pings", () => {
  it("say only \"mailbox\" when the worker files a received copy, once per statement", async () => {
    const received = await message("INBOUND");
    const sent = await pingsFrom(async () => {
      await worker.query("BEGIN");
      await worker.query(
        "INSERT INTO mailbox_items (id, message_id, account_id, folder) VALUES (gen_random_uuid(), $1, $2, 'INBOX')",
        [received, accountId],
      );
      await worker.query("UPDATE mailbox_items SET is_read = true WHERE message_id = $1", [received]);
      await worker.query("COMMIT");
    });
    // Postgres folds repeats in one transaction into one notice.
    expect(sent).toEqual(["mailbox"]);
  });

  it("say nothing for work that rolled back", async () => {
    const received = await message("INBOUND");
    const sent = await pingsFrom(async () => {
      await worker.query("BEGIN");
      await worker.query(
        "INSERT INTO mailbox_items (id, message_id, account_id, folder) VALUES (gen_random_uuid(), $1, $2, 'INBOX')",
        [received, accountId],
      );
      await worker.query("ROLLBACK");
    });
    expect(sent).toEqual([]);
  });

  it("say \"mailbox\" when a send is accepted, and nothing for a write that changes no provider id", async () => {
    const outbound = await message("OUTBOUND");
    const accepted = await pingsFrom(() =>
      worker.query("UPDATE messages SET provider_message_id = $1 WHERE id = $2", [`re_${crypto.randomUUID()}`, outbound]),
    );
    expect(accepted).toEqual(["mailbox"]);
    const unchanged = await pingsFrom(() =>
      worker.query("UPDATE messages SET provider_message_id = provider_message_id WHERE id = $1", [outbound]),
    );
    expect(unchanged).toEqual([]);
  });
});
