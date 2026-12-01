import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requirePermission, type AuthUser } from "@/lib/auth-token";
import {
  BACKUP_MODULES,
  buildBackup,
  deleteBackupFile,
  pruneOldFiles,
  resolveTables,
  safeBackupFilename,
  saveBackup,
  scopeSlug,
  takeSnapshot,
  type BackupFormat,
} from "@/lib/backup";

// ═══════════════════════════════════════════════════════════════
// GET  /api/system/backups   — list backups
// POST /api/system/backups   — create a backup
// ═══════════════════════════════════════════════════════════════

const FORMATS: BackupFormat[] = ["sql", "json", "csv"];

function stamp(): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${p(d.getMilliseconds(), 3)}`;
}

function clientIp(request: NextRequest): string {
  return (
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "unknown"
  );
}

async function keepDays(): Promise<number> {
  const setting = await db.systemSetting
    .findUnique({ where: { key: "backup.keep_days" } })
    .catch(() => null);
  const parsed = setting ? Number.parseInt(setting.value, 10) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 14;
}

export async function GET(request: NextRequest) {
  const auth = await requirePermission(request, "system.backup");
  if (!auth.ok) return auth.response;

  const records = await db.backupRecord.findMany({
    orderBy: { createdAt: "desc" },
    take: 100,
  });

  return NextResponse.json({
    backups: records.map((r) => ({
      ...r,
      moduleIds: (() => {
        try {
          return JSON.parse(r.moduleIds) as string[];
        } catch {
          return [];
        }
      })(),
    })),
    modules: BACKUP_MODULES,
    keepDays: await keepDays(),
  });
}

export async function POST(request: NextRequest) {
  const auth = await requirePermission(request, "system.backup");
  if (!auth.ok) return auth.response;
  const user: AuthUser = auth.user;

  let body: { scope?: unknown; format?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const format = body.format as BackupFormat;
  if (!FORMATS.includes(format)) {
    return NextResponse.json(
      { error: `Format must be one of: ${FORMATS.join(", ")}` },
      { status: 400 }
    );
  }

  // scope: "full" or array of module ids
  let moduleIds: string[] = [];
  if (body.scope !== "full") {
    if (!Array.isArray(body.scope) || body.scope.length === 0) {
      return NextResponse.json(
        { error: "Select at least one module, or choose full database" },
        { status: 400 }
      );
    }
    moduleIds = Array.from(new Set(body.scope.map(String)));
    const validIds = new Set(BACKUP_MODULES.map((m) => m.id));
    const invalid = moduleIds.filter((id) => !validIds.has(id));
    if (invalid.length > 0) {
      return NextResponse.json(
        { error: `Unknown module(s): ${invalid.join(", ")}` },
        { status: 400 }
      );
    }
  } else {
    moduleIds = BACKUP_MODULES.map((m) => m.id);
  }

  const isFull =
    body.scope === "full" || moduleIds.length === BACKUP_MODULES.length;
  const scopeLabel = isFull
    ? "Full database"
    : moduleIds
        .map((id) => BACKUP_MODULES.find((m) => m.id === id)?.label ?? id)
        .join(", ");

  const { tables, missing } = resolveTables(moduleIds);
  if (missing.length > 0 || tables.length === 0) {
    return NextResponse.json(
      { error: "Nothing to back up for that selection" },
      { status: 400 }
    );
  }

  const started = Date.now();
  try {
    const snapshot = await takeSnapshot(tables);
    const built = buildBackup(snapshot, {
      format,
      scopeLabel,
      moduleIds,
      stamp: stamp(),
    });
    await saveBackup(built);

    const record = await db.backupRecord.create({
      data: {
        filename: built.filename,
        scopeLabel,
        moduleIds: JSON.stringify(moduleIds),
        format,
        sizeBytes: built.buffer.length,
        tableCount: built.tableCount,
        rowCount: built.rowCount,
        createdById: user.id,
      },
    });

    // Retention pruning (files + matching DB rows)
    const days = await keepDays();
    const removedFiles = await pruneOldFiles(days);
    if (removedFiles.length > 0) {
      await db.backupRecord.deleteMany({
        where: { filename: { in: removedFiles } },
      });
    }

    await db.auditLog.create({
      data: {
        userId: user.id,
        action: "Backup Create",
        entity: "BackupRecord",
        entityId: record.id,
        metadata: JSON.stringify({
          filename: built.filename,
          format,
          scopeLabel,
          tables: built.tableCount,
          rows: built.rowCount,
          bytes: built.buffer.length,
          pruned: removedFiles.length,
          ms: Date.now() - started,
        }),
        ipAddress: clientIp(request),
      },
    });

    return NextResponse.json(
      { backup: { ...record, moduleIds } },
      { status: 201 }
    );
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Backup failed unexpectedly";
    await db.auditLog
      .create({
        data: {
          userId: user.id,
          action: "Backup Create Failed",
          entity: "BackupRecord",
          metadata: JSON.stringify({ format, scopeLabel, error: message }),
          ipAddress: clientIp(request),
        },
      })
      .catch(() => undefined);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

// ═══════════════════════════════════════════════════════════════
// DELETE /api/system/backups?id=<recordId>
// ═══════════════════════════════════════════════════════════════

export async function DELETE(request: NextRequest) {
  const auth = await requirePermission(request, "system.backup");
  if (!auth.ok) return auth.response;
  const user: AuthUser = auth.user;

  const id = request.nextUrl.searchParams.get("id");
  if (!id) {
    return NextResponse.json({ error: "Missing backup id" }, { status: 400 });
  }

  const record = await db.backupRecord.findUnique({ where: { id } });
  if (!record) {
    return NextResponse.json({ error: "Backup not found" }, { status: 404 });
  }

  if (safeBackupFilename(record.filename)) {
    await deleteBackupFile(record.filename);
  }
  await db.backupRecord.delete({ where: { id } });

  await db.auditLog.create({
    data: {
      userId: user.id,
      action: "Backup Delete",
      entity: "BackupRecord",
      entityId: id,
      metadata: JSON.stringify({ filename: record.filename }),
      ipAddress: clientIp(request),
    },
  });

  return NextResponse.json({ success: true });
}

export const dynamic = "force-dynamic";
