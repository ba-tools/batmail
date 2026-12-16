import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/platform/session";
import { internalErrorResponse } from "@/platform/http/api-errors";
import {
  BackupSettingsError,
  getBackupSettings,
  saveBackupSettings,
} from "@/modules/operations";

// GET /api/operations/backups: scheduled backups, where they go, the last run.
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  try {
    return NextResponse.json({ data: await getBackupSettings(auth.ctx) }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return internalErrorResponse("backup_settings_read_failed", error);
  }
}

// PUT /api/operations/backups: the owner's choices.
export async function PUT(request: NextRequest) {
  const auth = await requireSession(request);
  if (auth.response) return auth.response;
  const body = await request.json().catch(() => null);
  try {
    return NextResponse.json({ data: await saveBackupSettings(auth.ctx, body) });
  } catch (error) {
    if (error instanceof BackupSettingsError) {
      return NextResponse.json({ error: "Validation error", code: error.code }, { status: 400 });
    }
    return internalErrorResponse("backup_settings_save_failed", error);
  }
}
