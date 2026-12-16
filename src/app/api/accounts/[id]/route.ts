import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import { requireSession } from "@/platform/session";
import { internalErrorResponse } from "@/platform/http/api-errors";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import {
  deleteManagedAddress,
  SignatureTooLongError,
  storedSignature,
  ManagedAddressNotFoundError,
  updateManagedAddress,
} from "@/modules/addresses/infrastructure/managed-addresses";

// PATCH /api/accounts/[id] — update an account
const updateAccountSchema = z.object({
  displayName: z.string().optional(),
  isActive: z.boolean().optional(),
  // sanitized here; empty or null removes it.
  signatureHtml: z.string().max(100_000).nullable().optional(),
});

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;

  const { id } = await params;
  const body = await request.json();
  const correlationId = requestCorrelationId(request);

  const parsed = updateAccountSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation error", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const updateData: Prisma.AccountUpdateManyMutationInput = {};
  if (parsed.data.displayName !== undefined) {
    updateData.displayName = parsed.data.displayName;
  }
  if (parsed.data.isActive !== undefined) {
    updateData.isActive = parsed.data.isActive;
  }
  if (parsed.data.signatureHtml !== undefined) {
    try {
      updateData.signatureHtml = storedSignature(parsed.data.signatureHtml);
    } catch (error) {
      if (error instanceof SignatureTooLongError) {
        return NextResponse.json({ error: "SIGNATURE_TOO_LONG" }, { status: 400 });
      }
      throw error;
    }
  }

  try {
    const account = await updateManagedAddress(
      ctx,
      id,
      updateData,
    );
    return withCorrelationId(
      NextResponse.json({ data: account }),
      correlationId,
    );
  } catch (error) {
    if (error instanceof ManagedAddressNotFoundError) {
      return NextResponse.json({ error: "Account not found" }, { status: 404 });
    }
    return internalErrorResponse("account_update_failed", error, {
      accountId: id,
    });
  }
}

// DELETE /api/accounts/[id] — retire an account without deleting retained mail
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;

  const { id } = await params;
  const correlationId = requestCorrelationId(request);

  try {
    await deleteManagedAddress(
      ctx,
      id,
    );
    return withCorrelationId(
      NextResponse.json({ success: true }),
      correlationId,
    );
  } catch (error) {
    if (error instanceof ManagedAddressNotFoundError) {
      return NextResponse.json({ error: "Account not found" }, { status: 404 });
    }
    return internalErrorResponse("account_delete_failed", error, {
      accountId: id,
    });
  }
}
