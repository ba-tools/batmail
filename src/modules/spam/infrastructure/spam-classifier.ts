import type { Prisma } from "@/generated/prisma/client";
import type { RequestContext } from "@/platform/context";
import { assessAttachmentRisk } from "@/modules/attachments";
import type { RecordedAuthentication } from "@/modules/inbound";
import type { ParsedInboundEmail } from "@/modules/inbound";
import type { Delivery } from "@/modules/routing";
import {
  assessMessage,
  reputationKeys,
  scoreForMailbox,
  type Marks,
  type MessageAssessment,
  type SpamReason,
} from "@/modules/spam/domain/spam-score";

type Reader = Pick<Prisma.TransactionClient, "contact" | "senderReputation">;

export interface ClassifiedDelivery extends Omit<Delivery, "folder"> {
  folder: Delivery["folder"] | "SPAM";
  spamScore: number;
  spamReasons: SpamReason[];
}

/** The message's own spam signals, from the parsed email. */
export function assessInboundEmail(email: ParsedInboundEmail, authentication: RecordedAuthentication): MessageAssessment {
  return assessMessage({
    from: email.from,
    replyTo: email.replyTo,
    subject: email.subject,
    text: email.text,
    html: email.html,
    headers: email.headers,
    rfcMessageId: email.rfcMessageId,
    date: email.date,
    authentication,
    attachmentRisks: email.attachments.map((attachment) =>
      assessAttachmentRisk({ filename: attachment.filename, bytes: attachment.bytes }),
    ),
  });
}

/**
 * Scores each delivery against what its address knows about the sender
 * (contacts and the owner's marks), and sends the ones over the line to
 * Spam. Read in the transaction that creates the copies.
 */
export async function classifyDeliveries(
  database: Reader,
  ctx: RequestContext,
  deliveries: readonly Delivery[],
  message: MessageAssessment,
  from: string,
): Promise<ClassifiedDelivery[]> {
  if (deliveries.length === 0) return [];
  const keys = reputationKeys(from);
  const accountIds = deliveries.map((delivery) => delivery.accountId);
  const [contacts, marks] = keys
    ? await Promise.all([
        database.contact.findMany({
          where: { accountId: { in: accountIds }, normalizedAddress: keys.address },
          select: { accountId: true, sentCount: true, receivedCount: true },
        }),
        database.senderReputation.findMany({
          where: {
            accountId: { in: accountIds },
            OR: [
              { kind: "ADDRESS", value: keys.address },
              { kind: "DOMAIN", value: keys.domain },
            ],
          },
          select: { accountId: true, kind: true, spamCount: true, hamCount: true },
        }),
      ])
    : [[], []];
  const marksFor = (accountId: string, kind: "ADDRESS" | "DOMAIN"): Marks | null => {
    const row = marks.find((entry) => entry.accountId === accountId && entry.kind === kind);
    return row ? { spamCount: row.spamCount, hamCount: row.hamCount } : null;
  };
  return deliveries.map((delivery) => {
    const contact = contacts.find((entry) => entry.accountId === delivery.accountId);
    const result = scoreForMailbox(message, {
      contact: contact ? { sentCount: contact.sentCount, receivedCount: contact.receivedCount } : null,
      address: marksFor(delivery.accountId, "ADDRESS"),
      domain: marksFor(delivery.accountId, "DOMAIN"),
    });
    return {
      ...delivery,
      folder: result.isSpam ? "SPAM" : delivery.folder,
      spamScore: result.score,
      spamReasons: result.reasons,
    };
  });
}
