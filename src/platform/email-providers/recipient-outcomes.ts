import { z } from "zod";

/**
 * What a provider says happened to one recipient of a sent email.
 * Pure: adapters build these from signed events, and the suppression rule
 * below decides which addresses are no longer sent to.
 */
export const OUTCOME_KINDS = [
  /** The address doesn't exist or refuses mail for good. */
  "HARD_BOUNCE",
  /** A passing problem: a full mailbox, a server that was down. */
  "SOFT_BOUNCE",
  /** A bounce the provider couldn't classify. */
  "UNDETERMINED_BOUNCE",
  /** The recipient reported the email as spam. */
  "COMPLAINT",
] as const;

export type OutcomeKind = (typeof OUTCOME_KINDS)[number];

export const recipientOutcomeSchema = z
  .object({
    address: z.string().min(3).max(320),
    kind: z.enum(OUTCOME_KINDS),
    /**
     * True when the provider named this recipient as the one it happened to;
     * false when it only gave the email's recipients (Resend), so with
     * several recipients nobody can say which one bounced.
     */
    exact: z.boolean(),
    /** The provider's own short reason (SES's bounce subtype), when safe. */
    detail: z.string().max(64).optional(),
  })
  .strict();

export type RecipientOutcome = z.infer<typeof recipientOutcomeSchema>;

export const MAX_OUTCOMES = 100;

const ADDRESS = /^[^@\s<>]+@[^@\s<>]+$/;
const DETAIL = /^[A-Za-z0-9_.-]{1,64}$/;

/** The bare, lower-case address of "Name <address>" or "address"; null if it isn't one. */
export function bareAddress(value: string): string | null {
  const match = value.match(/<([^<>]+)>\s*$/);
  const address = (match?.[1] ?? value).trim().toLowerCase();
  return address.length <= 320 && ADDRESS.test(address) ? address : null;
}

/** A provider's detail kept only when it is a plain code (never free text). */
export function safeDetail(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const code = value.replace(/\s+/g, "");
  return DETAIL.test(code) ? code : undefined;
}

/** Outcomes read back from storage; anything malformed is dropped. */
export function readOutcomes(value: unknown): RecipientOutcome[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const parsed = recipientOutcomeSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

export type Suppression = { address: string; reason: "BOUNCE" | "COMPLAINT"; detail?: string };

/**
 * Which addresses to stop sending to. Only hard bounces and complaints
 * count; soft and unclassified bounces never suppress. An outcome counts
 * only for an address the email was really sent to (To, Cc or Bcc), and an
 * outcome that doesn't say which recipient it concerns counts only when the
 * email had exactly one. A complaint wins over a bounce for the same address.
 */
export function suppressionsFor(outcomes: readonly RecipientOutcome[], sentTo: readonly string[]): Suppression[] {
  const recipients = new Set(sentTo.map((address) => bareAddress(address)).filter((address) => address !== null));
  const chosen = new Map<string, Suppression>();
  for (const outcome of outcomes) {
    if (outcome.kind !== "HARD_BOUNCE" && outcome.kind !== "COMPLAINT") continue;
    const address = bareAddress(outcome.address);
    if (!address || !recipients.has(address)) continue;
    if (!outcome.exact && recipients.size !== 1) continue;
    const reason = outcome.kind === "COMPLAINT" ? "COMPLAINT" : "BOUNCE";
    const earlier = chosen.get(address);
    if (earlier?.reason === "COMPLAINT") continue;
    chosen.set(address, { address, reason, ...(safeDetail(outcome.detail) ? { detail: safeDetail(outcome.detail) } : {}) });
  }
  return [...chosen.values()];
}
