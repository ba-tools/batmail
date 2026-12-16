import crypto from "node:crypto";
import { z } from "zod";
import { MailProviderError } from "@/platform/email-providers/mail-provider";

const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
const REQUEST_TIMEOUT_MS = 15_000;

/** What a Cloudflare connection stores in the vault, as one JSON secret. */
export const cloudflareCredentialSchema = z
  .object({
    accountId: z.string().regex(/^[0-9a-f]{32}$/i),
    apiToken: z.string().min(20).max(512),
    // The token's own id, read when the key is checked; with the token's
    // SHA-256 it forms R2's S3 credentials.
    tokenId: z.string().regex(/^[0-9a-f]{32}$/i).optional(),
  })
  .strict();

export type CloudflareCredential = z.infer<typeof cloudflareCredentialSchema>;

export function parseCloudflareCredential(secret: string): CloudflareCredential {
  let value: unknown;
  try {
    value = JSON.parse(secret);
  } catch {
    throw new MailProviderError("CLOUDFLARE_CREDENTIAL_MALFORMED", false, "INVALID_INPUT");
  }
  const parsed = cloudflareCredentialSchema.safeParse(value);
  if (!parsed.success) {
    throw new MailProviderError("CLOUDFLARE_CREDENTIAL_MALFORMED", false, "INVALID_INPUT");
  }
  return parsed.data;
}

/** Stable JSON, so the same key always stores (and compares) the same way. */
export function serializeCloudflareCredential(credential: CloudflareCredential) {
  return JSON.stringify({
    accountId: credential.accountId.toLowerCase(),
    apiToken: credential.apiToken,
    ...(credential.tokenId ? { tokenId: credential.tokenId.toLowerCase() } : {}),
  });
}

/** R2's S3 credentials for an API token (Cloudflare's documented derivation). */
export function r2S3Credentials(credential: CloudflareCredential) {
  if (!credential.tokenId) {
    throw new MailProviderError("CLOUDFLARE_TOKEN_ID_MISSING", false, "INVALID_CREDENTIAL");
  }
  return {
    accessKeyId: credential.tokenId,
    secretAccessKey: crypto.createHash("sha256").update(credential.apiToken).digest("hex"),
  };
}

const envelopeSchema = z.object({
  success: z.boolean(),
  errors: z
    .array(z.object({ code: z.number().optional(), message: z.string().optional() }).passthrough())
    .optional()
    .default([]),
  result: z.unknown().optional(),
  result_info: z
    .object({
      page: z.number().optional(),
      total_pages: z.number().optional(),
      cursor: z.string().optional(),
    })
    .passthrough()
    .optional(),
});

export type CloudflareEnvelope = z.infer<typeof envelopeSchema>;

export class CloudflareRequestError extends MailProviderError {
  constructor(
    code: string,
    retryable: boolean,
    reason: ConstructorParameters<typeof MailProviderError>[2],
    public readonly httpStatus: number | null,
    public readonly cloudflareCodes: number[],
  ) {
    super(code, retryable, reason);
    this.name = "CloudflareRequestError";
  }
}

function failure(status: number | null, codes: number[]): CloudflareRequestError {
  if (status === null) {
    return new CloudflareRequestError("CLOUDFLARE_UNREACHABLE", true, "TEMPORARY", null, codes);
  }
  if (status === 401) {
    return new CloudflareRequestError("CLOUDFLARE_INVALID_TOKEN", false, "INVALID_CREDENTIAL", status, codes);
  }
  if (status === 403) {
    return new CloudflareRequestError("CLOUDFLARE_PERMISSION_DENIED", false, "INSUFFICIENT_PERMISSION", status, codes);
  }
  if (status === 429 || status >= 500) {
    return new CloudflareRequestError("CLOUDFLARE_TEMPORARY", true, "TEMPORARY", status, codes);
  }
  if (status === 400 || status === 404 || status === 409 || status === 422) {
    return new CloudflareRequestError(
      status === 404 ? "CLOUDFLARE_NOT_FOUND" : "CLOUDFLARE_REJECTED",
      false,
      "INVALID_INPUT",
      status,
      codes,
    );
  }
  return new CloudflareRequestError("CLOUDFLARE_REJECTED", false, "UNKNOWN", status, codes);
}

/**
 * A thin client for Cloudflare's v4 API with one account token. Errors are
 * classified, never passed on as Cloudflare's own text.
 */
export class CloudflareApi {
  constructor(
    readonly credential: CloudflareCredential,
    private readonly fetchImpl: typeof fetch = (...args) => fetch(...args),
  ) {}

  get accountId() {
    return this.credential.accountId;
  }

  async raw(path: string, init: RequestInit = {}) {
    try {
      return await this.fetchImpl(`${CLOUDFLARE_API}${path}`, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          authorization: `Bearer ${this.credential.apiToken}`,
          ...(init.body && !(init.body instanceof FormData)
            ? { "content-type": "application/json" }
            : {}),
          ...init.headers,
        },
      });
    } catch {
      throw failure(null, []);
    }
  }

  async request<T = unknown>(path: string, init: RequestInit = {}): Promise<{
    result: T;
    info: CloudflareEnvelope["result_info"];
  }> {
    const response = await this.raw(path, init);
    const body = envelopeSchema.safeParse(await response.json().catch(() => null));
    const codes = body.success
      ? body.data.errors.flatMap((error) => (typeof error.code === "number" ? [error.code] : []))
      : [];
    if (!response.ok || !body.success || !body.data.success) {
      throw failure(response.ok ? 502 : response.status, codes);
    }
    return { result: body.data.result as T, info: body.data.result_info };
  }

  /** Like `request`, but a 404 is "not there" rather than an error. */
  async find<T = unknown>(path: string): Promise<T | null> {
    try {
      return (await this.request<T>(path)).result;
    } catch (error) {
      if (error instanceof CloudflareRequestError && error.httpStatus === 404) return null;
      throw error;
    }
  }
}
