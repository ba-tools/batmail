import { NextResponse, NextRequest } from "next/server";
import { listUsableDomains } from "@/modules/domains/infrastructure/domain-queries";
import { requireSession } from "@/platform/session";

export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;

  const domains = await listUsableDomains();
  return NextResponse.json({ domains });
}
