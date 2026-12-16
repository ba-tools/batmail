import { ListBucketsCommand } from "@aws-sdk/client-s3";
import { NextResponse } from "next/server";
import { checkDatabase } from "@/platform/db";
import { s3 } from "@/platform/storage/s3";

export const dynamic = "force-dynamic";

type CheckState = "ok" | "error";

export async function GET() {
  const checks: Record<"database" | "objectStorage", CheckState> = {
    database: "error",
    objectStorage: "error",
  };

  try {
    await checkDatabase();
    checks.database = "ok";
  } catch {
    // Dependency detail belongs in private operational telemetry, not HTTP responses.
  }

  try {
    await s3.send(new ListBucketsCommand({}));
    checks.objectStorage = "ok";
  } catch {
    // Dependency detail belongs in private operational telemetry, not HTTP responses.
  }

  const ready = Object.values(checks).every((state) => state === "ok");

  return NextResponse.json(
    { status: ready ? "ready" : "not_ready", checks },
    {
      status: ready ? 200 : 503,
      headers: {
        "Cache-Control": "private, no-store, no-cache, max-age=0, must-revalidate",
        Pragma: "no-cache",
        Expires: "0",
      },
    },
  );
}
