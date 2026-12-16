import { z } from "zod";

/** The name before the @ of an alias: as for an address. */
export const aliasNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9._+-]*[a-z0-9])?$/i);

const optionalText = (max: number) => z.string().max(max).nullable().optional().transform((value) => value ?? null);

/** Labels as the label menu allows them. */
const LABEL_PATTERN = /^[^<>{}\u0000-\u001f]+$/;

export const ruleSchema = z
  .object({
    enabled: z.boolean().default(true),
    // The name before the @; * for any run of characters.
    matchRecipient: z
      .string()
      .trim()
      .max(130)
      .regex(/^[a-z0-9._+*-]*$/i)
      .nullable()
      .optional()
      .transform((value) => value || null),
    matchFrom: optionalText(320),
    matchSubject: optionalText(200),
    action: z.enum(["DELIVER", "FORWARD", "REJECT"]),
    accountId: z.string().uuid().nullable().optional().transform((value) => value ?? null),
    forwardTo: z
      .string()
      .trim()
      .max(320)
      .regex(/^[^@\s<>",;]+@[^@\s<>",;]+\.[^@\s<>",;]+$/)
      .nullable()
      .optional()
      .transform((value) => value || null),
    label: z
      .string()
      .trim()
      .max(64)
      .refine((value) => value === "" || LABEL_PATTERN.test(value))
      .nullable()
      .optional()
      .transform((value) => value || null),
    skipInbox: z.boolean().default(false),
  })
  .strict()
  .refine((rule) => rule.action !== "FORWARD" || (rule.accountId && rule.forwardTo), {
    message: "A forward needs an address to send from and one to send to",
  });
