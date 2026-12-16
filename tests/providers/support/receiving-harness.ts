import type {
  ProviderName,
  ProviderWebhookCodec,
  ReceivingProvider,
} from "@/platform/email-providers/capabilities";

/** One provider message for an email: Resend makes one, Cloudflare one per recipient. */
export type Delivery = { providerMessageId: string; recipients: string[] };

/**
 * One provider under the shared contract suite:
 * its real adapter and webhook codec, with the provider's side simulated in
 * memory. Amazon SES adds a harness.
 */
export interface ReceivingHarness {
  provider: ProviderName;
  maxRawBytes: number;
  receiving: ReceivingProvider;
  codec: ProviderWebhookCodec;
  /** Whether a notice's event id is separate from the provider message id. */
  distinctEventIds: boolean;
  /** Whether acknowledging removes the email at the provider (a drop box). */
  acknowledgeRemoves: boolean;
  /** Answers the adapter's downloads; installed as the global fetch. */
  fetch: (input: string | URL | Request) => Promise<Response>;
  /**
   * The provider accepts an email (named by the test) for these recipients;
   * delivering it again replaces its bytes. Returns its provider messages.
   */
  deliver(email: { providerMessageId: string; raw: Uint8Array; recipients: string[] }): Delivery[];
  /** Whether the provider still holds this provider message. */
  holds(providerMessageId: string): boolean;
  /** The provider's deletes (acknowledgements) fail until turned off. */
  failDeletes(on: boolean): void;
  /** The provider's next download times out or fails. */
  failNextFetch(kind: "timeout" | "error"): void;
  signInbound(
    event: { eventId: string; providerMessageId: string; recipients: string[] },
    secret: string,
    sentAt?: Date,
  ): { body: string; headers: Record<string, string> };
  /** Present for providers with signed delivery events. */
  signDelivery?(
    event: {
      eventId: string;
      providerMessageId: string;
      status: "ACCEPTED" | "DELIVERED" | "BOUNCED";
      occurredAt: Date;
    },
    secret: string,
    sentAt?: Date,
  ): { body: string; headers: Record<string, string> };
  newWebhookSecret(): string;
}
