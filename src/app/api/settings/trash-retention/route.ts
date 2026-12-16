import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { requestCorrelationId, withCorrelationId } from "@/platform/correlation/correlation";
import { internalErrorResponse } from "@/platform/http/api-errors";
import {
  getTrashRetention,
  setTrashRetention,
  TRASH_RETENTION_DAYS,
  TrashRetentionError,
} from "@/modules/mail-storage";

function body(policy: { trashRetentionDays: number | null; updatedAt: Date | null }) {
  return {
    data: {
      trashRetentionDays: policy.trashRetentionDays,
      choices: TRASH_RETENTION_DAYS,
      updatedAt: policy.updatedAt?.toISOString() ?? null,
    },
  };
}

// GET /api/settings/trash-retention: how long Trash keeps mail (null: until
// the owner empties it).
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  return NextResponse.json(body(await getTrashRetention(ctx)), {
    headers: { "Cache-Control": "no-store" },
  });
}

const updateSchema = z
  .object({
    trashRetentionDays: z.union([z.literal(null), z.number().int()]),
  })
  .strict();

// PUT /api/settings/trash-retention: sets the policy, or turns it off.
export async function PUT(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const { ctx } = auth;
  const parsed = updateSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Validation error" }, { status: 400 });
  }
  try {
    const policy = await setTrashRetention(ctx, parsed.data);
    return withCorrelationId(NextResponse.json(body(policy)), requestCorrelationId(request));
  } catch (error) {
    if (error instanceof TrashRetentionError) {
      return NextResponse.json({ error: error.code }, { status: 400 });
    }
    return internalErrorResponse("trash_retention_failed", error, {});
  }
}
