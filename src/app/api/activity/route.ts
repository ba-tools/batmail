import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireSession } from "@/platform/session";
import { listActivity } from "@/modules/activity/infrastructure/activity-log";
import { ACTIVITY_ACTORS, ACTIVITY_CATEGORIES } from "@/modules/activity/domain/activity-catalog";

const querySchema = z.object({
  category: z.enum(ACTIVITY_CATEGORIES).nullable(),
  who: z.enum(ACTIVITY_ACTORS).nullable(),
  problems: z.enum(["1"]).nullable(),
  cursor: z.string().max(200).nullable(),
  limit: z.coerce.number().int().min(1).max(100).nullable(),
});

// GET /api/activity — the audit log in plain terms, newest first, filterable.
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const params = request.nextUrl.searchParams;
  const parsed = querySchema.safeParse({
    category: params.get("category"),
    who: params.get("who"),
    problems: params.get("problems"),
    cursor: params.get("cursor"),
    limit: params.get("limit"),
  });
  if (!parsed.success) {
    return NextResponse.json({ error: "Validation error" }, { status: 400 });
  }
  return NextResponse.json(
    await listActivity(auth.ctx, {
      category: parsed.data.category,
      who: parsed.data.who,
      problemsOnly: parsed.data.problems === "1",
      cursor: parsed.data.cursor,
      limit: parsed.data.limit ?? 50,
    }),
  );
}
