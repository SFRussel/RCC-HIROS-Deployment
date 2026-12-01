import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { db } from "@/lib/db";
import { requirePermission, type AuthUser } from "@/lib/auth-token";
import {
  MAX_UPLOAD_BYTES,
  decodeBackup,
  detectSourceType,
  parsePreview,
  pruneStaging,
  safeUploadName,
  saveUploadedFile,
} from "@/lib/restore";

// ═══════════════════════════════════════════════════════════════
// GET  /api/system/restores   — recent restore history
// POST /api/system/restores   — upload a backup file (staged)
// ═══════════════════════════════════════════════════════════════

function clientIp(request: NextRequest): string {
  return (
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "unknown"
  );
}

export async function GET(request: NextRequest) {
  const auth = await requirePermission(request, "system.restore");
  if (!auth.ok) return auth.response;

  const restores = await db.restoreRecord.findMany({
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  return NextResponse.json({ restores });
}

export async function POST(request: NextRequest) {
  const auth = await requirePermission(request, "system.restore");
  if (!auth.ok) return auth.response;
  const user: AuthUser = auth.user;

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json(
      { error: "Expected a multipart upload with a 'file' field." },
      { status: 400 }
    );
  }

  const file = form.get("file");
  if (!file || typeof file === "string") {
    return NextResponse.json({ error: "No file uploaded." }, { status: 400 });
  }
  if (file.size === 0) {
    return NextResponse.json({ error: "The uploaded file is empty." }, { status: 400 });
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return NextResponse.json(
      { error: "File exceeds the 200 MB limit." },
      { status: 413 }
    );
  }

  const buffer = Buffer.from(await file.arrayBuffer());

  let text: string;
  let sourceType: ReturnType<typeof detectSourceType>;
  let preview;
  try {
    text = decodeBackup(buffer);
    sourceType = detectSourceType(text);
    preview = parsePreview(text, sourceType);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Unrecognised backup file." },
      { status: 400 }
    );
  }

  const id = randomUUID();
  const filename = `${id}-${safeUploadName(file.name)}`;
  await saveUploadedFile(filename, buffer);
  await pruneStaging();

  const record = await db.restoreRecord.create({
    data: {
      id,
      filename,
      sourceType,
      mode: preview.tables.length === 21 ? "full" : "modules",
      status: "validated",
      message: JSON.stringify(preview),
      createdById: user.id,
    },
  });

  await db.auditLog.create({
    data: {
      userId: user.id,
      action: "Restore Upload",
      entity: "RestoreRecord",
      entityId: id,
      metadata: JSON.stringify({
        originalName: file.name,
        bytes: file.size,
        sourceType,
        rowCount: preview.rowCount,
      }),
      ipAddress: clientIp(request),
    },
  });

  return NextResponse.json({ restore: record, preview }, { status: 201 });
}
