import { NextRequest, NextResponse } from "next/server";
import { readFile } from "fs/promises";
import { db } from "@/lib/db";
import { requirePermission } from "@/lib/auth-token";
import {
  decodeBackup,
  detectSourceType,
  parsePreview,
  stagingPath,
} from "@/lib/restore";

// GET /api/system/restores/[id]/preview
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requirePermission(request, "system.restore");
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const record = await db.restoreRecord.findUnique({ where: { id } });
  if (!record) {
    return NextResponse.json({ error: "Restore not found" }, { status: 404 });
  }

  let buffer: Buffer;
  try {
    buffer = await readFile(stagingPath(record.filename));
  } catch {
    return NextResponse.json(
      { error: "Staged upload is missing or expired (24h). Upload the file again." },
      { status: 410 }
    );
  }

  try {
    const text = decodeBackup(buffer);
    const sourceType = detectSourceType(text);
    const preview = parsePreview(text, sourceType);
    await db.restoreRecord.update({
      where: { id },
      data: { message: JSON.stringify(preview), status: "validated" },
    });
    return NextResponse.json({ restore: record, preview });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Could not read backup." },
      { status: 400 }
    );
  }
}

export const dynamic = "force-dynamic";
