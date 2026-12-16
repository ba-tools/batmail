import { NextRequest } from "next/server";
import { ownerDeliverabilityRoute } from "@/app/api/_lib/deliverability-route";
import { removeSuppression } from "@/modules/deliverability/infrastructure/suppression";

// DELETE /api/deliverability/suppressions/<id>: the owner takes an address
// off the suppression list (audited); a new bounce puts it back.
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return ownerDeliverabilityRoute(request, "suppression_remove_failed", (await params).id, removeSuppression);
}
