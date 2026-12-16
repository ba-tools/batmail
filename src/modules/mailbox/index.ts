// The mailbox module's public surface: other modules import only from here.
export { mailboxDisplayName, normalizedSenderAddress } from "./domain/mailbox-address";
export { attachmentRisks } from "./infrastructure/mailbox-service";
export { eraseComposerCopies, lockMessageReferences, requestPurgeIfUnreferenced } from "./infrastructure/message-references";
