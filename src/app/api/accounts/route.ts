import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isUniqueViolation } from "@/platform/db";
import { requireSession } from "@/platform/session";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { classifyError, logPrivateError } from "@/platform/telemetry/safe-logging";
import { mailboxCreated } from "@/modules/onboarding";
import { ADDRESS_NAME, MAX_ADDRESS_NAME } from "@/modules/addresses/domain/address-name";
import { listActiveAddresses, listArchivedAddresses } from "@/modules/addresses/infrastructure/address-queries";
import {
  createManagedAddress,
  ManagedAddressDomainNotFoundError,
  ManagedAddressNameIsAliasError,
  SignatureTooLongError,
  storedSignature,
} from "@/modules/addresses/infrastructure/managed-addresses";

// GET /api/accounts — the addresses in use; `?scope=archived` lists the
// archived ones, with their domain, for browsing history.
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;

  try {
    if (request.nextUrl.searchParams.get("scope") === "archived") {
      const archived = await listArchivedAddresses();
      return NextResponse.json({ data: archived });
    }
    const data = await listActiveAddresses();

    return NextResponse.json({ data });
  } catch (error) {
    return internalErrorResponse("account_list_failed", error, {});
  }
}

// POST /api/accounts — create a new account
const createAccountSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name is required")
    .max(MAX_ADDRESS_NAME, "Name must be 64 characters or fewer")
    .regex(
      ADDRESS_NAME,
      "Use letters, numbers, dots, underscores, plus signs, or hyphens",
    ),
  domain: z.string().min(1, "Domain is required"),
  displayName: z.string().trim().min(1).max(120).optional(),
  // sanitized here; empty or null means none.
  signatureHtml: z.string().max(100_000).nullable().optional(),
});

export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;

  const body = await request.json();

  const parsed = createAccountSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation error", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { name, domain: domainName, displayName, signatureHtml } = parsed.data;
  const correlationId = requestCorrelationId(request);

  try {
    const account = await createManagedAddress(
      ctx,
      {
        localpart: name,
        domain: domainName,
        displayName,
        signatureHtml: storedSignature(signatureHtml ?? null),
      },
    );
    // The mailbox is made either way; the setup can still be finished by hand.
    await mailboxCreated(ctx).catch((error) =>
      logPrivateError("onboarding_finish_failed", { correlationId, error: classifyError(error) }),
    );
    return withCorrelationId(
      NextResponse.json({ data: account }, { status: 201 }),
      correlationId,
    );
  } catch (error) {
    if (error instanceof SignatureTooLongError) {
      return NextResponse.json(
        { error: "The signature is too long", code: "SIGNATURE_TOO_LONG" },
        { status: 400 },
      );
    }
    if (error instanceof ManagedAddressDomainNotFoundError) {
      return NextResponse.json(
        { error: `Domain not registered: ${domainName}` },
        { status: 404 },
      );
    }
    if (error instanceof ManagedAddressNameIsAliasError) {
      return NextResponse.json(
        { error: "That name is an alias already", code: "NAME_IS_ALIAS" },
        { status: 409 },
      );
    }
    if (isUniqueViolation(error)) {
      return NextResponse.json(
        { error: "Account with this email already exists" },
        { status: 409 },
      );
    }
    return internalErrorResponse("account_create_failed", error, {});
  }
}
