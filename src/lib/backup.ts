// ═══════════════════════════════════════════════════════════════
// RCC-HIROS — Backup exporter
//
// Builds a logical backup of the app database from inside the app
// container (no mysqldump / Docker access needed):
//   - sql   : portable dump (DELETE + INSERT, restorable via mariadb)
//   - json  : app-native structured backup
//   - csv   : ZIP of one CSV per table + manifest.json
//
// All reads run inside a single REPEATABLE READ transaction so the
// snapshot is consistent while the app keeps serving.
// ═══════════════════════════════════════════════════════════════

import { db } from "@/lib/db";
import { mkdir, readdir, stat, unlink, writeFile } from "fs/promises";
import path from "path";
import { gzipSync } from "zlib";

// ── Table registry ───────────────────────────────────────────────
// Modules the user can pick. dependsOn pulls in parent tables so the
// selected rows stay restorable (foreign keys).

export interface BackupModule {
  id: string;
  label: string;
  tables: string[];
  dependsOn?: string[];
}

export const BACKUP_MODULES: readonly BackupModule[] = [
  {
    id: "employees",
    label: "Employees & Profiling",
    tables: [
      "ContractType",
      "Employee",
      "EmployeeCertificate",
      "EmployeeFile",
    ],
    dependsOn: ["rbac"],
  },
  {
    id: "attendance",
    label: "Attendance",
    tables: ["Attendance"],
    dependsOn: ["employees"],
  },
  {
    id: "leave",
    label: "Leave Management",
    tables: ["LeaveType", "LeaveBalance", "LeaveRequest", "LeaveApproval"],
    dependsOn: ["employees"],
  },
  {
    id: "evaluation",
    label: "Performance Evaluation",
    tables: [
      "EvaluationPeriod",
      "EvaluationForm",
      "EvaluationCriterion",
      "Evaluation",
      "EvaluationResponse",
    ],
    dependsOn: ["employees"],
  },
  {
    id: "fpas",
    label: "FPAS",
    tables: ["FpasSubmission"],
    dependsOn: ["employees"],
  },
  {
    id: "rbac",
    label: "Roles & Groups",
    tables: ["Group", "Role", "RolePermission"],
  },
  {
    id: "settings",
    label: "Settings & Audit",
    tables: ["SystemSetting", "AuditLog"],
  },
  {
    id: "biometrics",
    label: "Biometrics",
    tables: ["BiometricTemplate"],
    dependsOn: ["employees"],
  },
] as const;

/** Restore-safe insertion order (parents before children). */
export const TABLE_ORDER = [
  "Group",
  "Role",
  "RolePermission",
  "ContractType",
  "Employee",
  "EmployeeCertificate",
  "EmployeeFile",
  "BiometricTemplate",
  "Attendance",
  "LeaveType",
  "LeaveBalance",
  "LeaveRequest",
  "LeaveApproval",
  "EvaluationPeriod",
  "EvaluationForm",
  "EvaluationCriterion",
  "Evaluation",
  "EvaluationResponse",
  "FpasSubmission",
  "SystemSetting",
  "AuditLog",
] as const;

const KNOWN_TABLES = new Set<string>(TABLE_ORDER);

/** Expand module ids into the ordered table list (with parent closure). */
export function resolveTables(moduleIds: string[]): {
  tables: string[];
  missing: string[];
} {
  const missing = moduleIds.filter(
    (id) => !BACKUP_MODULES.some((m) => m.id === id)
  );
  const wanted = new Set<string>();
  const addModule = (id: string, seen: Set<string>) => {
    if (seen.has(id)) return;
    seen.add(id);
    const mod = BACKUP_MODULES.find((m) => m.id === id);
    if (!mod) return;
    for (const d of mod.dependsOn ?? []) addModule(d, seen);
    for (const t of mod.tables) wanted.add(t);
  };
  const seen = new Set<string>();
  for (const id of moduleIds) addModule(id, seen);
  return {
    tables: TABLE_ORDER.filter((t) => wanted.has(t)),
    missing,
  };
}

// ── Storage ─────────────────────────────────────────────────────

export const BACKUP_DIR = path.join(process.cwd(), "uploads", "backups");
const MAX_BACKUP_BYTES = 250 * 1024 * 1024;

export type BackupFormat = "sql" | "json" | "csv";

export const FORMAT_EXT: Record<BackupFormat, string> = {
  sql: "sql.gz",
  json: "json.gz",
  csv: "csv.zip",
};

export interface BuiltBackup {
  filename: string;
  buffer: Buffer;
  tableCount: number;
  rowCount: number;
}

// ── Value serialization ────────────────────────────────────────

type Row = Record<string, unknown>;

function sqlValue(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Date) {
    return `'${v.toISOString().slice(0, 23).replace("T", " ")}'`;
  }
  if (Buffer.isBuffer(v)) return `X'${v.toString("hex")}'`;
  const s = String(v);
  return `'${s
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\0/g, "\\0")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\x1a/g, "\\Z")}'`;
}

function jsonValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (Buffer.isBuffer(v)) return { __type: "Buffer", base64: v.toString("base64") };
  if (typeof v === "bigint") return v.toString();
  return v;
}

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString();
  if (Buffer.isBuffer(v)) return v.toString("base64");
  if (typeof v === "boolean") return v ? "true" : "false";
  return String(v);
}

function csvEscape(cell: string): string {
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

function toCsv(rows: Row[]): string {
  const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
  const lines: string[] = [];
  // BOM keeps Excel happy with UTF-8
  lines.push("\uFEFF" + columns.map(csvEscape).join(","));
  for (const row of rows) {
    lines.push(columns.map((c) => csvEscape(csvCell(row[c]))).join(","));
  }
  return lines.join("\r\n");
}

// ── ZIP (stored, no compression — CSV files are small) ─────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d: Date): { time: number; date: number } {
  return {
    time: ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | (Math.floor(d.getSeconds() / 2) & 0x1f),
    date: (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f),
  };
}

export function zipStore(files: { name: string; data: Buffer }[], when = new Date()): Buffer {
  const { time, date } = dosDateTime(when);
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const crc = crc32(file.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(file.data.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(file.data.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    locals.push(local, nameBuf, file.data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + file.data.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, end]);
}

// ── Snapshot ────────────────────────────────────────────────────

export interface Snapshot {
  tables: Record<string, Row[]>;
  rowCount: number;
}

/** Read all selected tables in one consistent snapshot. */
export async function takeSnapshot(tables: string[]): Promise<Snapshot> {
  const invalid = tables.filter((t) => !KNOWN_TABLES.has(t));
  if (invalid.length > 0) throw new Error(`Unknown table(s): ${invalid.join(", ")}`);

  const snapshot: Record<string, Row[]> = {};
  await db.$transaction(
    async (tx) => {
      for (const table of tables) {
        const rows = await tx.$queryRawUnsafe<Row[]>(
          `SELECT * FROM \`${table}\``
        );
        snapshot[table] = rows;
      }
    },
    { isolationLevel: "RepeatableRead", maxWait: 15_000, timeout: 120_000 }
  );

  let rowCount = 0;
  for (const t of tables) rowCount += snapshot[t]?.length ?? 0;
  return { tables: snapshot, rowCount };
}

// ── Builders ────────────────────────────────────────────────────

export interface BuildOptions {
  format: BackupFormat;
  scopeLabel: string;
  moduleIds: string[];
  stamp: string;
  appVersion?: string;
}

export function buildBackup(snapshot: Snapshot, opts: BuildOptions): BuiltBackup {
  const tables = Object.keys(snapshot.tables);
  const generatedAt = new Date().toISOString();
  const base = `backup-${scopeSlug(opts.moduleIds)}-${opts.stamp}`;

  let payload: Buffer;

  if (opts.format === "sql") {
    const out: string[] = [];
    out.push(`-- RCC-HIROS logical backup`);
    out.push(`-- Generated: ${generatedAt}`);
    out.push(`-- Scope: ${opts.scopeLabel}`);
    out.push(`-- Tables: ${tables.length}, rows: ${snapshot.rowCount}`);
    out.push(`-- Restore: mariadb -u root -p rcc_hiros < this-file.sql`);
    out.push(`SET NAMES utf8mb4;`);
    out.push(`SET FOREIGN_KEY_CHECKS=0;`);
    for (const table of tables) {
      const rows = snapshot.tables[table];
      out.push(``);
      out.push(`-- Table: ${table} (${rows.length} rows)`);
      out.push(`DELETE FROM \`${table}\`;`);
      for (const row of rows) {
        const cols = Object.keys(row);
        const vals = cols.map((c) => sqlValue(row[c]));
        out.push(
          `INSERT INTO \`${table}\` (${cols.map((c) => `\`${c}\``).join(", ")}) VALUES (${vals.join(", ")});`
        );
      }
    }
    out.push(``);
    out.push(`SET FOREIGN_KEY_CHECKS=1;`);
    out.push(`-- Dump completed ${generatedAt}`);
    payload = gzipSync(Buffer.from(out.join("\n"), "utf8"), { level: 9 });
  } else if (opts.format === "json") {
    const normalized: Record<string, unknown[]> = {};
    for (const table of tables) {
      normalized[table] = snapshot.tables[table].map((row) => {
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(row)) out[key] = jsonValue(value);
        return out;
      });
    }
    const doc = {
      meta: {
        app: "RCC-HIROS",
        version: 1,
        generatedAt,
        scope: opts.scopeLabel,
        moduleIds: opts.moduleIds,
        tableCount: tables.length,
        rowCount: snapshot.rowCount,
        appVersion: opts.appVersion ?? null,
      },
      tables: normalized,
    };
    payload = gzipSync(Buffer.from(JSON.stringify(doc), "utf8"), { level: 9 });
  } else {
    const files: { name: string; data: Buffer }[] = [];
    for (const table of tables) {
      files.push({
        name: `${table}.csv`,
        data: Buffer.from(toCsv(snapshot.tables[table]), "utf8"),
      });
    }
    files.push({
      name: "manifest.json",
      data: Buffer.from(
        JSON.stringify(
          {
            app: "RCC-HIROS",
            generatedAt,
            scope: opts.scopeLabel,
            moduleIds: opts.moduleIds,
            tables: Object.fromEntries(
              tables.map((t) => [t, snapshot.tables[t].length])
            ),
            note: "CSV bundle is export-only; use .sql or .json for restore.",
          },
          null,
          2
        ),
        "utf8"
      ),
    });
    payload = zipStore(files);
  }

  if (payload.length > MAX_BACKUP_BYTES) {
    throw new Error(
      `Backup too large (${(payload.length / 1e6).toFixed(1)} MB). Reduce the scope or contact IT.`
    );
  }

  return {
    filename: `${base}.${FORMAT_EXT[opts.format]}`,
    buffer: payload,
    tableCount: tables.length,
    rowCount: snapshot.rowCount,
  };
}

// ── File helpers ───────────────────────────────────────────────

export function safeBackupFilename(name: string): string | null {
  const base = path.basename(name);
  if (base !== name) return null;
  if (!/^backup-[\w.:-]+\.(sql\.gz|json\.gz|csv\.zip)$/.test(base)) return null;
  return base;
}

export async function saveBackup(built: BuiltBackup): Promise<void> {
  await mkdir(BACKUP_DIR, { recursive: true });
  await writeFile(path.join(BACKUP_DIR, built.filename), built.buffer);
}

export async function deleteBackupFile(filename: string): Promise<void> {
  const safe = safeBackupFilename(filename);
  if (!safe) return;
  await unlink(path.join(BACKUP_DIR, safe)).catch(() => undefined);
}

/** Delete files that no longer have a DB record (orphans from failed writes). */
export async function pruneOrphanFiles(keep: Set<string>): Promise<void> {
  const files = await readdir(BACKUP_DIR).catch(() => [] as string[]);
  for (const file of files) {
    if (!keep.has(file)) await deleteBackupFile(file);
  }
}

/** Retention: delete files older than keepDays (DB rows handled by caller). */
export async function pruneOldFiles(keepDays: number): Promise<string[]> {
  if (keepDays <= 0) return [];
  const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000;
  const files = await readdir(BACKUP_DIR).catch(() => [] as string[]);
  const removed: string[] = [];
  for (const file of files) {
    const full = path.join(BACKUP_DIR, file);
    const info = await stat(full).catch(() => null);
    if (info && info.mtimeMs < cutoff) {
      await deleteBackupFile(file);
      removed.push(file);
    }
  }
  return removed;
}

export function scopeSlug(moduleIds: string[]): string {
  if (moduleIds.length === 0) return "full";
  return moduleIds.length === BACKUP_MODULES.length
    ? "full"
    : moduleIds.slice().sort().join("-");
}
