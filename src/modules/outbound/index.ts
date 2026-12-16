// The outbound module's public surface: other modules import only from here.
export { DeliveryEventError, recordDeliveryEvent } from "./infrastructure/delivery-events";
export { OutboundCommandError, completeOutboundQueue, queueOutboundMessage, reserveOutboundMessage } from "./infrastructure/queue-outbound";
export type { CopiedAttachmentInput, QueueOutboundInput } from "./infrastructure/queue-outbound";
