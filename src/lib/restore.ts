// ═══════════════════════════════════════════════════════════════
// RCC-HIROS — Restore engine
//
// Restores app-generated backups (.sql.gz / .json.gz) and validated
// third-party mariadb-dump .sql files. Runs inside the app container
// against the configured database, using a direct MariaDB connection
// because the app image has no `mariadb` CLI.
//
// Safety model:
//   - caller creates a full safety backup BEFORE calling execute()
//   - app-generated restores run in a transaction (rollback on error)
//   - external dumps may contain DDL (auto-commit) and are flagged
// ═══════════════════════════════════════════════════════════════

import { mkdir, readdir, readFile, stat, unlink, writeFile } from "fs/promises";
import path from "path";
import { gunzipSync } from "zlib";
import { createConnection } from "mariadb";
import { TABLE_ORDER } from "@/lib/backup";

export const STAGING_DIR = path.join(process.cwd(), "uploads", "restore-staging");

export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

export type RestoreSourceType = "app_sql" | "app_json" | "external_sql";

export interface RestorePreview {
  sourceType: RestoreSourceType;
  external: boolean;
  generatedAt: string | null;
  scope: string | null;
  appVersion: string | null;
  tables: { name: string; rows: number }[];
  rowCount: number;
  warnings: string[];
}

const KNOWN_TABLES = new Set<string>(TABLE_ORDER);

// ── Upload / staging helpers ────────────────────────────────────

export function safeUploadName(name: string): string {
  const base = path.basename(name).replace(/[^\w.-]+/g, "_");
  return base.slice(0, 120) || "backup.sql";
}

export function stagingPath(filename: string): string {
  // filename is always the server-generated "<id>-<safeName>"
  return path.join(STAGING_DIR, path.basename(filename));
}

export async function saveUploadedFile(
  filename: string,
  data: Buffer
): Promise<void> {
  await mkdir(STAGING_DIR, { recursive: true });
  await writeFile(stagingPath(filename), data);
}

export async function deleteUploadedFile(filename: string): Promise<void> {
  await unlink(stagingPath(filename)).catch(() => undefined);
}

/** Remove staged uploads older than 24h. */
export async function pruneStaging(): Promise<void> {
  const files = await readdir(STAGING_DIR).catch(() => [] as string[]);
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const file of files) {
    const info = await stat(path.join(STAGING_DIR, file)).catch(() => null);
    if (info && info.mtimeMs < cutoff) {
      await unlink(path.join(STAGING_DIR, file)).catch(() => undefined);
    }
  }
}

// ── Decode / detect ─────────────────────────────────────────────

function isGzip(buf: Buffer): boolean {
  return buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

/**
 * Decompress (if gzipped) and decode to text.
 * Rejects UTF-16 dumps and binary garbage with actionable messages —
 * this is the exact trap that broke a previous manual restore.
 */
export function decodeBackup(buf: Buffer): string {
  if (buf.length === 0) throw new Error("The uploaded file is empty.");
  if (buf.length > MAX_UPLOAD_BYTES)
    throw new Error("Backup file is larger than the 200 MB limit.");

  if (buf[0] === 0xff && buf[1] === 0xfe)
    throw new Error(
      "This file is UTF-16 (not UTF-8). Re-save it as UTF-8, or use the original .sql/.gz file — text editors can corrupt database dumps."
    );
  if (buf[0] === 0xfe && buf[1] === 0xff)
    throw new Error(
      "This file is UTF-16 big-endian. Re-save it as UTF-8, or use the original file."
    );

  let raw = buf;
  if (isGzip(buf)) {
    try {
      raw = gunzipSync(buf, { maxOutputLength: MAX_UPLOAD_BYTES });
    } catch {
      throw new Error("The gzip file appears to be corrupt or truncated.");
    }
  }

  // Binary guard: SQL/JSON are text; NUL bytes in the first 1 KB mean the
  // file is a zip / image / binary dump we cannot execute.
  const probe = raw.subarray(0, 1024);
  if (probe.includes(0)) {
    throw new Error(
      "This looks like a binary file, not a SQL/JSON backup. ZIP/CSV exports are export-only and cannot be restored."
    );
  }

  return raw.toString("utf8");
}

export function detectSourceType(text: string): RestoreSourceType {
  const head = text.slice(0, 4096);
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{")) return "app_json";
  if (head.includes("RCC-HIROS logical backup")) return "app_sql";
  if (/\bINSERT\s+INTO\b/i.test(text) || /\bCREATE\s+TABLE\b/i.test(text))
    return "external_sql";
  throw new Error(
    "Could not recognise this file as a backup. Expected an RCC-HIROS .sql/.json backup or a mariadb-dump .sql file."
  );
}

// ── Preview ─────────────────────────────────────────────────────

export function parsePreview(
  text: string,
  sourceType: RestoreSourceType
): RestorePreview {
  const warnings: string[] = [];
  const tables = new Map<string, number>();

  if (sourceType === "app_json") {
    let doc: {
      meta?: Record<string, unknown>;
      tables?: Record<string, unknown[]>;
    };
    try {
      doc = JSON.parse(text);
    } catch {
      throw new Error("The JSON backup is not valid JSON.");
    }
    if (!doc.tables || typeof doc.tables !== "object")
      throw new Error("The JSON backup has no 'tables' section.");
    if (Array.isArray(doc.tables.AuditLog)) {
      warnings.push(
        "This backup includes AuditLog: restoring it replaces newer audit entries with the older ones from the backup."
      );
    }
    for (const [name, rows] of Object.entries(doc.tables)) {
      if (!KNOWN_TABLES.has(name)) {
        warnings.push(`Unknown table "${name}" will be ignored.`);
        continue;
      }
      tables.set(name, Array.isArray(rows) ? rows.length : 0);
    }
    const meta = doc.meta ?? {};
    return {
      sourceType,
      external: false,
      generatedAt: typeof meta.generatedAt === "string" ? meta.generatedAt : null,
      scope: typeof meta.scope === "string" ? meta.scope : null,
      appVersion: typeof meta.appVersion === "string" ? meta.appVersion : null,
      tables: [...tables].map(([name, rows]) => ({ name, rows })),
      rowCount: [...tables.values()].reduce((a, b) => a + b, 0),
      warnings,
    };
  }

  // SQL (app or external)
  const insertRe = /^\s*INSERT\s+INTO\s+`?([A-Za-z0-9_]+)`?/gim;
  let match: RegExpExecArray | null;
  let rowCount = 0;
  while ((match = insertRe.exec(text)) !== null) {
    const name = match[1];
    rowCount++;
    if (KNOWN_TABLES.has(name)) {
      tables.set(name, (tables.get(name) ?? 0) + 1);
    } else {
      warnings.push(`Statement writes to non-application table "${name}".`);
    }
  }

  if (tables.size === 0) {
    const createRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?([A-Za-z0-9_]+)`?/gi;
    while ((match = createRe.exec(text)) !== null) {
      if (KNOWN_TABLES.has(match[1])) tables.set(match[1], 0);
    }
  }

  const generatedMatch = text.match(/^--\s*Generated:\s*(.+)$/m);
  const scopeMatch = text.match(/^--\s*Scope:\s*(.+)$/m);

  if (sourceType === "external_sql") {
    warnings.push(
      "External dump: it may contain CREATE/DROP statements outside a transaction. A safety backup is taken automatically first."
    );
    if (/\bDROP\s+DATABASE\b|\bCREATE\s+DATABASE\b|\bALTER\s+USER\b|\bGRANT\s+/i.test(text))
      warnings.push("The file contains database-level or user statements — those are blocked on execute.");
  }

  return {
    sourceType,
    external: sourceType === "external_sql",
    generatedAt: generatedMatch?.[1]?.trim() ?? null,
    scope: scopeMatch?.[1]?.trim() ?? null,
    appVersion: null,
    tables: [...tables].map(([name, rows]) => ({ name, rows })),
    rowCount,
    warnings,
  };
}

// ── SQL generation from a JSON backup ───────────────────────────

const ISO_DATETIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string" && ISO_DATETIME.test(value)) {
    return `'${value.slice(0, 23).replace("T", " ").replace("Z", "")}'`;
  }
  const s = String(value);
  return `'${s
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\0/g, "\\0")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\x1a/g, "\\Z")}'`;
}

function decodeJsonCell(value: unknown): unknown {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as { __type?: string }).__type === "Buffer"
  ) {
    return Buffer.from(String((value as { base64?: string }).base64 ?? ""), "base64");
  }
  return value;
}

/** Generate FK-safe DELETE + INSERT statements from a JSON backup. */
export function jsonBackupToSql(
  doc: { tables: Record<string, Record<string, unknown>[]> },
  dbName: string
): { sql: string; tablesUsed: string[] } {
  const out: string[] = [];
  const present = TABLE_ORDER.filter(
    (t) => Array.isArray(doc.tables[t]) && doc.tables[t].length >= 0
  );

  out.push("SET FOREIGN_KEY_CHECKS=0;");
  for (const table of [...present].reverse()) {
    out.push(`DELETE FROM \`${table}\`;`);
  }
  for (const table of present) {
    const rows = doc.tables[table];
    for (const row of rows) {
      const cols = Object.keys(row);
      if (cols.length === 0) continue;
      const values = cols.map((c) => sqlLiteral(decodeJsonCell(row[c])));
      out.push(
        `INSERT INTO \`${table}\` (${cols.map((c) => `\`${c}\``).join(", ")}) VALUES (${values.join(", ")});`
      );
    }
  }
  out.push("SET FOREIGN_KEY_CHECKS=1;");
  out.push(`-- Restored into ${dbName}`);
  return { sql: out.join("\n"), tablesUsed: present };
}

// ── Execution ───────────────────────────────────────────────────

function parseDatabaseUrl() {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is not configured");
  const url = new URL(raw);
  if (url.protocol !== "mysql:") throw new Error("DATABASE_URL must be a mysql:// URL");
  const database = url.pathname.replace(/^\//, "");
  if (!database) throw new Error("DATABASE_URL is missing a database name");
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 3306,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
  };
}

const BLOCKED_SQL =
  /\b(DROP\s+DATABASE|CREATE\s+DATABASE|ALTER\s+USER|CREATE\s+USER|DROP\s+USER|RENAME\s+USER|GRANT\s+|REVOKE\s+|SET\s+GLOBAL|LOAD\s+DATA|INTO\s+OUTFILE|INTO\s+DUMPFILE|SHUTDOWN)\b/i;

export interface ExecuteResult {
  tablesUsed: string[];
  statements: number;
  external: boolean;
}

/**
 * Execute a decoded backup against the live database.
 * App-generated backups run in a transaction; the caller must have
 * created a safety backup first.
 */
export async function executeRestore(
  text: string,
  preview: RestorePreview
): Promise<ExecuteResult> {
  const cfg = parseDatabaseUrl();

  if (preview.sourceType === "external_sql" && BLOCKED_SQL.test(text)) {
    throw new Error(
      "This dump contains database-level/user statements (DROP DATABASE, GRANT, SET GLOBAL, …) which are not allowed. Remove those statements and upload again."
    );
  }

  let sql: string;
  let tablesUsed: string[];
  if (preview.sourceType === "app_json") {
    const doc = JSON.parse(text) as {
      tables: Record<string, Record<string, unknown>[]>;
    };
    const generated = jsonBackupToSql(doc, cfg.database);
    sql = generated.sql;
    tablesUsed = generated.tablesUsed;
  } else {
    sql = text;
    tablesUsed = preview.tables.map((t) => t.name);
  }

  const conn = await createConnection({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    multipleStatements: true,
    connectTimeout: 15000,
    allowPublicKeyRetrieval: true,
  });

  const external = preview.sourceType === "external_sql";
  try {
    await conn.query("SET FOREIGN_KEY_CHECKS=0");
    if (!external) await conn.beginTransaction();
    try {
      await conn.query(sql);
      if (!external) await conn.commit();
    } catch (err) {
      if (!external) await conn.rollback().catch(() => undefined);
      throw err;
    } finally {
      await conn.query("SET FOREIGN_KEY_CHECKS=1").catch(() => undefined);
    }
    return {
      tablesUsed,
      statements: (sql.match(/;\s*(?:\n|$)/g) ?? []).length,
      external,
    };
  } finally {
    await conn.end().catch(() => undefined);
  }
}
