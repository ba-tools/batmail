import { NextRequest } from "next/server";
import { z } from "zod";
import { ownerDomainRoute } from "@/app/api/_lib/domain-owner-route";
import { finishArchive } from "@/modules/domains/infrastructure/domain-lifecycle";

type Params = { params: Promise<{ id: string }> };

const finishSchema = z
  .object({
    // The owner discards the mail still waiting, having seen how much.
    discardReceipts: z.boolean().optional(),
  })
  .strict();

// POST /api/domains/[id]/archive/finish — finish an archive waiting on
// mail it accepted. Owner only.
export async function POST(request: NextRequest, { params }: Params) {
  return ownerDomainRoute(request, params, "domain_archive_finish_failed", finishSchema, (ctx, id, body) =>
    finishArchive(ctx, id, body),
  );
}
