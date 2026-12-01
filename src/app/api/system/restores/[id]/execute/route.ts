import { NextRequest, NextResponse } from "next/server";
import { readFile } from "fs/promises";
import { db } from "@/lib/db";
import { requirePermission, type AuthUser } from "@/lib/auth-token";
import {
  BACKUP_MODULES,
  buildBackup,
  resolveTables,
  saveBackup,
  takeSnapshot,
} from "@/lib/backup";
import {
  decodeBackup,
  detectSourceType,
  executeRestore,
  parsePreview,
  stagingPath,
  deleteUploadedFile,
} from "@/lib/restore";

// ═══════════════════════════════════════════════════════════════
// POST /api/system/restores/[id]/execute
//   body: { confirm: "RESTORE", acknowledgeExternal?: boolean }
// ═══════════════════════════════════════════════════════════════

function clientIp(request: NextRequest): string {
  return (
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "unknown"
  );
}

function stamp(): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${p(d.getMilliseconds(), 3)}`;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requirePermission(request, "system.restore");
  if (!auth.ok) return auth.response;
  const user: AuthUser = auth.user;

  const { id } = await params;

  let body: { confirm?: unknown; acknowledgeExternal?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (body.confirm !== "RESTORE") {
    return NextResponse.json(
      { error: 'Type "RESTORE" in the confirmation field to proceed.' },
      { status: 400 }
    );
  }

  const record = await db.restoreRecord.findUnique({ where: { id } });
  if (!record) {
    return NextResponse.json({ error: "Restore not found" }, { status: 404 });
  }
  if (record.status === "completed") {
    return NextResponse.json(
      { error: "This upload has already been restored." },
      { status: 409 }
    );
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

  let preview;
  try {
    const text = decodeBackup(buffer);
    const sourceType = detectSourceType(text);
    preview = parsePreview(text, sourceType);

    if (preview.external && body.acknowledgeExternal !== true) {
      return NextResponse.json(
        {
          error:
            "This is an external database dump. Tick the acknowledgement checkbox to confirm you understand it may replace the schema.",
        },
        { status: 400 }
      );
    }

    // 1. Safety backup of the CURRENT database (full) before touching anything.
    const full = resolveTables(BACKUP_MODULES.map((m) => m.id));
    const snapshot = await takeSnapshot(full.tables);
    const safety = buildBackup(snapshot, {
      format: "sql",
      scopeLabel: "Safety backup before restore",
      moduleIds: BACKUP_MODULES.map((m) => m.id),
      stamp: stamp(),
    });
    await saveBackup(safety);
    await db.backupRecord.create({
      data: {
        filename: safety.filename,
        scopeLabel: "Safety backup before restore",
        moduleIds: JSON.stringify(BACKUP_MODULES.map((m) => m.id)),
        format: "sql",
        sizeBytes: safety.buffer.length,
        tableCount: safety.tableCount,
        rowCount: safety.rowCount,
        createdById: user.id,
      },
    });

    // 2. Execute the restore.
    const result = await executeRestore(text, preview);

    // 3. Mark complete + audit.
    const updated = await db.restoreRecord.update({
      where: { id },
      data: {
        status: "completed",
        safetyBackup: safety.filename,
        mode: preview.tables.length === 21 ? "full" : "modules",
        message: JSON.stringify({ preview, result }),
      },
    });

    await db.auditLog.create({
      data: {
        userId: user.id,
        action: "Restore Execute",
        entity: "RestoreRecord",
        entityId: id,
        metadata: JSON.stringify({
          sourceType: preview.sourceType,
          tables: result.tablesUsed.length,
          safetyBackup: safety.filename,
        }),
        ipAddress: clientIp(request),
      },
    });

    await deleteUploadedFile(record.filename);

    return NextResponse.json({
      success: true,
      restore: updated,
      safetyBackup: safety.filename,
      tablesUsed: result.tablesUsed,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Restore failed.";
    await db.restoreRecord
      .update({
        where: { id },
        data: {
          status: "failed",
          message: JSON.stringify({ preview, error: message }),
        },
      })
      .catch(() => undefined);

    await db.auditLog
      .create({
        data: {
          userId: user.id,
          action: "Restore Failed",
          entity: "RestoreRecord",
          entityId: id,
          metadata: JSON.stringify({ error: message }),
          ipAddress: clientIp(request),
        },
      })
      .catch(() => undefined);

    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export const dynamic = "force-dynamic";
