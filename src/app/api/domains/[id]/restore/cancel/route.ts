import { NextRequest } from "next/server";
import { ownerDomainRoute } from "@/app/api/_lib/domain-owner-route";
import { cancelRestore } from "@/modules/domains/infrastructure/domain-lifecycle";

type Params = { params: Promise<{ id: string }> };

// POST /api/domains/[id]/restore/cancel — cancel an unfinished restore: the
// domain is archived again and its names free. Owner only.
export async function POST(request: NextRequest, { params }: Params) {
  return ownerDomainRoute(request, params, "domain_restore_cancel_failed", null, (ctx, id) =>
    cancelRestore(ctx, id),
  );
}
