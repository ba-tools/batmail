import { describe, expect, it } from "vitest";
import { resendEventFromRecord } from "@/platform/email-providers/resend/resend-adapter";
import type { ProviderSendRecord } from "@/platform/email-providers/capabilities";
import { isDueForLook, nextLookAfterMs } from "@/modules/outbound/infrastructure/delivery-status-checks";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const checkedAt = new Date("2026-12-17T10:00:00Z");

function record(lastEvent: string | null, to = ["Ada <ada@example.net>"]): ProviderSendRecord {
  return {
    providerMessageId: "re-1",
    from: "me@example.com",
    to,
    cc: [],
    bcc: [],
    replyTo: [],
    subject: "Hello",
    createdAt: checkedAt,
    lastEvent,
  };
}

describe("Resend's latest event on a send, read by polling", () => {
  it.each([
    ["delivered", "DELIVERED"],
    ["opened", "DELIVERED"],
    ["clicked", "DELIVERED"],
    ["delivery_delayed", "DELAYED"],
    ["bounced", "BOUNCED"],
    ["complained", "COMPLAINED"],
    ["failed", "FAILED"],
    ["suppressed", "FAILED"],
    ["canceled", "CANCELLED"],
  ])("reads %s as %s", (lastEvent, status) => {
    expect(resendEventFromRecord(record(lastEvent), checkedAt)).toMatchObject({
      providerEventId: `lookup:re-1:${lastEvent}`,
      providerMessageId: "re-1",
      eventType: `email.${lastEvent}`,
      status,
      occurredAt: checkedAt,
    });
  });

  it.each(["sent", "queued", "scheduled", "something_new", null])("adds nothing to accepted for %s", (lastEvent) => {
    expect(resendEventFromRecord(record(lastEvent), checkedAt)).toBeNull();
  });

  it("names the recipients of a complaint, and of a send Resend refused for an earlier hard bounce", () => {
    expect(resendEventFromRecord(record("complained"), checkedAt)?.recipients).toEqual([
      { address: "ada@example.net", kind: "COMPLAINT", exact: false },
    ]);
    expect(resendEventFromRecord(record("suppressed"), checkedAt)?.recipients).toEqual([
      { address: "ada@example.net", kind: "HARD_BOUNCE", exact: false, detail: "Suppressed" },
    ]);
  });

  it("can't tell a lasting bounce from a full mailbox, so a bounce suppresses nobody", () => {
    expect(resendEventFromRecord(record("bounced"), checkedAt)?.recipients).toEqual([
      { address: "ada@example.net", kind: "UNDETERMINED_BOUNCE", exact: false },
    ]);
    expect(resendEventFromRecord(record("delivered"), checkedAt)?.recipients).toBeUndefined();
  });
});

describe("when a sent email is asked about again", () => {
  const now = new Date("2026-12-17T12:00:00Z");
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it("asks often while it is new, and less as it ages", () => {
    expect(nextLookAfterMs("ACCEPTED", 2 * MINUTE)).toBe(MINUTE);
    expect(nextLookAfterMs("ACCEPTED", 30 * MINUTE)).toBe(5 * MINUTE);
    expect(nextLookAfterMs("DELAYED", 5 * HOUR)).toBe(HOUR);
    expect(nextLookAfterMs("DELAYED", 2 * DAY)).toBe(6 * HOUR);
    // Delivered: only a spam report can still come.
    expect(nextLookAfterMs("DELIVERED", 2 * MINUTE)).toBe(6 * HOUR);
  });

  it("asks a send never asked about at once, then at its pace", () => {
    expect(isDueForLook({ status: "ACCEPTED", acceptedAt: ago(30_000), statusCheckedAt: null }, now)).toBe(true);
    expect(isDueForLook({ status: "ACCEPTED", acceptedAt: ago(3 * MINUTE), statusCheckedAt: ago(30_000) }, now)).toBe(false);
    expect(isDueForLook({ status: "ACCEPTED", acceptedAt: ago(3 * MINUTE), statusCheckedAt: ago(MINUTE) }, now)).toBe(true);
    expect(isDueForLook({ status: "DELIVERED", acceptedAt: ago(DAY), statusCheckedAt: ago(5 * HOUR) }, now)).toBe(false);
    expect(isDueForLook({ status: "DELIVERED", acceptedAt: ago(DAY), statusCheckedAt: ago(6 * HOUR) }, now)).toBe(true);
  });

  it("stops asking about a send that never reaches a final status", () => {
    // Accepted four days ago and never heard of since: it stays as it is.
    expect(isDueForLook({ status: "ACCEPTED", acceptedAt: ago(4 * DAY + MINUTE), statusCheckedAt: ago(7 * HOUR) }, now)).toBe(false);
    expect(isDueForLook({ status: "DELAYED", acceptedAt: ago(4 * DAY - HOUR), statusCheckedAt: ago(7 * HOUR) }, now)).toBe(true);
    // A delivered one is watched for two days.
    expect(isDueForLook({ status: "DELIVERED", acceptedAt: ago(2 * DAY + MINUTE), statusCheckedAt: ago(7 * HOUR) }, now)).toBe(false);
    expect(isDueForLook({ status: "ACCEPTED", acceptedAt: null, statusCheckedAt: null }, now)).toBe(false);
  });
});
