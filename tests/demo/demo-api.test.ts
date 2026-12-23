import { beforeEach, describe, expect, it } from "vitest";
import { answer } from "@demo/api/router";
import { accounts, drafts, messages, resetWorld } from "@demo/api/world";

const NOW = new Date("2026-03-12T10:24:00.000Z");

function call(method: string, path: string, body?: unknown) {
  return answer(method, new URL(path, "https://demo.example"), body === undefined ? null : JSON.stringify(body));
}

type Rows = { data: Array<{ id: string; accountId: string; subject: string | null; folder?: string }> };

describe("the demo's API", () => {
  beforeEach(() => resetWorld(NOW));

  it("answers every screen's first call", () => {
    for (const path of [
      "/api/emails?folder=INBOX&conversations=1",
      "/api/drafts",
      "/api/mailbox/summary",
      "/api/accounts",
      "/api/accounts?scope=archived",
      "/api/accounts/domains",
      "/api/domains",
      "/api/domains/dns-tokens",
      "/api/domains/webhooks",
      "/api/providers",
      "/api/routing",
      "/api/deliverability",
      "/api/trusted-senders",
      "/api/activity",
      "/api/session",
      "/api/devices",
      "/api/privacy",
      "/api/settings/trash-retention",
      "/api/operations/backups",
      "/api/operations/updates",
      "/api/operations/warnings",
      "/api/onboarding",
      "/api/contacts?q=ma",
    ]) {
      expect(call("GET", path).status, path).toBe(200);
    }
  });

  it("shows several domains, and conversations as one row", () => {
    const inbox = call("GET", "/api/emails?folder=INBOX&conversations=1").body as Rows;
    const catalogue = inbox.data.filter((row) => row.subject?.endsWith("Spring catalogue"));
    expect(catalogue).toHaveLength(1);
    expect(new Set(accounts.map((account) => account.emailAddress.split("@")[1])).size).toBe(3);
    expect(inbox.data.every((row) => row.folder === "INBOX")).toBe(true);
  });

  it("keeps Trash and Spam out of the all-mail list", () => {
    const all = call("GET", "/api/emails").body as Rows;
    expect(all.data.some((row) => row.folder === "TRASH" || row.folder === "SPAM")).toBe(false);
  });

  it("replies and sends in memory, with a note that it's a demo", () => {
    const parent = messages.find((each) => each.subject === "Re: Spring catalogue" && each.from)!;
    const created = call("POST", "/api/drafts", { accountId: parent.accountId, mode: "reply", parentMessageId: parent.id });
    expect(created.status).toBe(201);
    const draft = (created.body as { data: { id: string; subject: string; recipients: Array<{ address: string }> } }).data;
    expect(draft.subject).toBe("Re: Spring catalogue");
    expect(draft.recipients.map((each) => each.address)).toEqual(["maya@example.net"]);

    expect(call("PATCH", `/api/drafts/${draft.id}`, { expectedRevision: 1, html: "<p>Uncoated, please.</p>" }).status).toBe(200);
    const sent = call("POST", `/api/drafts/${draft.id}/send`);
    expect(sent.status).toBe(200);
    expect(sent.notice).toMatch(/demo/i);
    expect(drafts.some((each) => each.id === draft.id)).toBe(false);
    const message = messages.find((each) => each.id === (sent.body as { data: { messageId: string } }).data.messageId)!;
    expect(message).toMatchObject({ folder: "SENT", threadId: parent.threadId, text: "Uncoated, please." });
  });

  it("keeps a draft's plain text as written: entities decoded once, no tag left", () => {
    const draft = drafts[0]!;
    const html = "<p>Use &amp;lt;b&amp;gt; for bold &amp; &lt;i&gt; too</p><<b>p>Hi</p>";
    expect(call("PATCH", `/api/drafts/${draft.id}`, { expectedRevision: draft.revision, html }).status).toBe(200);
    expect(draft.text).toBe("Use &lt;b&gt; for bold & <i> too\np>Hi");
  });

  it("refuses a stale draft save, as the app does", () => {
    const draft = drafts[0]!;
    expect(call("PATCH", `/api/drafts/${draft.id}`, { expectedRevision: draft.revision + 5, subject: "x" }).status).toBe(409);
  });

  it("moves mail to Trash and back", () => {
    const target = messages.find((each) => each.folder === "INBOX")!;
    const targets = [{ messageId: target.id, accountId: target.accountId }];
    call("POST", "/api/emails/bulk", { targets, action: "delete" });
    expect(target.folder).toBe("TRASH");
    call("POST", "/api/emails/bulk", { targets, action: "restore" });
    expect(target.folder).toBe("INBOX");
  });

  it("says what it can't do instead of reaching a provider", () => {
    for (const [method, path] of [
      ["POST", "/api/providers"],
      ["POST", "/api/domains"],
      ["DELETE", "/api/domains/x"],
    ] as const) {
      const reply = call(method, path, {});
      expect(reply.status, path).toBe(403);
      expect(reply.notice).toMatch(/demo/i);
    }
  });

  it("routes a test address through the rules", () => {
    const domainId = accounts[0]!.domainId;
    const invoice = call("POST", "/api/routing/try", {
      domainId,
      recipient: "hello@example.com",
      from: "billing@example.net",
      subject: "Invoice INV-1",
    }).body as { data: { outcome: string; via?: string } };
    expect(invoice.data).toMatchObject({ outcome: "deliver", via: "rule" });
    const alias = call("POST", "/api/routing/try", { domainId, recipient: "info@example.com" }).body as {
      data: { via?: string };
    };
    expect(alias.data.via).toBe("alias");
    const press = call("POST", "/api/routing/try", { domainId, recipient: "press@example.com" }).body as {
      data: { outcome: string };
    };
    expect(press.data.outcome).toBe("forward");
  });

  it("starts again from the same mail after a reset", () => {
    const before = messages.length;
    call("POST", "/api/mailbox/purge", { scope: "all" });
    resetWorld(NOW);
    expect(messages).toHaveLength(before);
  });
});
