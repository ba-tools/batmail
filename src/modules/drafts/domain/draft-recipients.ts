export interface DraftRecipientInput {
  type: "TO" | "CC" | "BCC" | "REPLY_TO";
  address: string;
}

export function nestedDraftRecipientRows(
  recipients: DraftRecipientInput[],
) {
  return recipients.map((recipient, ordinal) => ({
    ...recipient,
    normalizedAddress: recipient.address.trim().toLowerCase(),
    ordinal,
  }));
}
