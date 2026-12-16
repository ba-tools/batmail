import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ownerRoutingRoute } from "@/app/api/_lib/routing-route";
import { deleteRule, updateRule } from "@/modules/routing/infrastructure/routing-admin";
import { ruleSchema } from "@/modules/routing/domain/routing-schemas";

const notFound = () => NextResponse.json({ error: "Not found", code: "RULE_NOT_FOUND" }, { status: 404 });

// PUT /api/routing/rules/:id — the whole rule, as edited.
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return notFound();
  return ownerRoutingRoute(request, "routing_rule_update_failed", ruleSchema, (ctx, body) =>
    updateRule(ctx, id, body),
  );
}

// DELETE /api/routing/rules/:id
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return notFound();
  return ownerRoutingRoute(request, "routing_rule_delete_failed", null, (ctx) => deleteRule(ctx, id));
}
