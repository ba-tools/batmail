import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ownerRoutingRoute } from "@/app/api/_lib/routing-route";
import { removeAlias } from "@/modules/routing/infrastructure/routing-admin";

// DELETE /api/routing/aliases/:id
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: "Not found", code: "ALIAS_NOT_FOUND" }, { status: 404 });
  }
  return ownerRoutingRoute(request, "routing_alias_delete_failed", null, (ctx) => removeAlias(ctx, id));
}
