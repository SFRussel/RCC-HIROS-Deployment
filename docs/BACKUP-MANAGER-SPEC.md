# RCC-HIROS — Backup Manager: Feature Spec

Status: approved design (pending implementation)
Owner: System Admin only
Decisions locked: module/table selection · backup + download + restore ·
System Admin only · CSV = ZIP of per-table CSVs · restore accepts app backups
AND validated third-party mariadb-dump files.

---

## 1. Purpose

Give System Admin a page to:
1. Create a backup of the whole database or selected modules/tables
2. Download it in a portable format
3. Restore an old backup back into the live database (replacing current data)

---

## 2. Output formats

| Format | File | Use |
|---|---|---|
| SQL dump | `backup-<scope>-<yyyymmdd-HHMMSS>.sql.gz` | portable restore on any MariaDB |
| JSON | `backup-<scope>-<yyyymmdd-HHMMSS>.json.gz` | app-native restore (type-safe, atomic) |
| CSV bundle | `backup-<scope>-<yyyymmdd-HHMMSS>.csv.zip` | Excel/reporting — one CSV per table + `manifest.json` |

Rules:
- CSV is **export-only** (never a restore source).
- CSVs: UTF-8 with BOM (Excel-friendly), ISO dates, binary fields base64.
- SQL: `SET FOREIGN_KEY_CHECKS=0; DELETE FROM <t>; INSERT ...; SET FOREIGN_KEY_CHECKS=1;`
- `_prisma_migrations` is never included.
- All backups written to `uploads/backups/` (persistent volume) + downloadable.

## 3. Module → table registry (selector)

| Module | Tables |
|---|---|
| Employees & Profiling | Employee, ContractType, EmployeeCertificate, EmployeeFile |
| Attendance | Attendance |
| Leave | LeaveType, LeaveBalance, LeaveRequest, LeaveApproval |
| Evaluation | EvaluationPeriod, EvaluationForm, EvaluationCriterion, Evaluation, EvaluationResponse |
| FPAS | FpasSubmission |
| Roles & Groups | Role, RolePermission, Group |
| Settings & Audit | SystemSetting, AuditLog |
| Biometrics | BiometricTemplate |
| **Full database** | all of the above |

## 4. Permissions

- `system.backup` — create / list / download / delete backups
- `system.restore` — upload / preview / execute restores (separate, higher risk)
- Both granted to **System Admin** by default; grantable later via Role editor.

## 5. API

```
POST   /api/system/backups                 { scope: "full"|moduleIds[], format }
GET    /api/system/backups                 list (date, scope, format, size, by, status)
GET    /api/system/backups/:id/download    streamed download
DELETE /api/system/backups/:id             delete file + record

POST   /api/system/restores                upload file (multipart) → staged
GET    /api/system/restores/:id/preview    parsed summary: tables, row counts, dump date,
                                           app/schema version, compatibility verdict
POST   /api/system/restores/:id/execute    typed confirm -> safety backup -> atomic restore
GET    /api/system/restores                recent restore history
```

## 6. Restore flow (safety rails)

1. Upload (size-limited; staged in `uploads/restore-staging/`, auto-cleaned)
2. Validate:
   - reject UTF-16 / BOM / binary-garbage files with a clear error
     (known trap: a dump re-saved by a text editor)
   - detect format: app SQL / app JSON / third-party mariadb-dump
   - third-party dumps: mark "EXTERNAL" and require an extra checkbox
3. Preview: dump date, tables, row counts, schema/migration version vs current
   - schema mismatch → warn; offer "run migrations after restore"
4. Execute:
   - typed confirmation (`RESTORE`)
   - automatic **safety backup** of current DB (full SQL) first — undo = restore it
   - restore inside ONE transaction, FK-safe order deletes/inserts
     (FK checks disabled per-session, pinned via interactive transaction)
   - failure → rollback; nothing half-loaded
   - audit log entry (user, file, size, scope, result, IP)
5. Optional maintenance mode during the restore (SystemSetting flag blocks writes)

## 7. Data model (new migration)

```prisma
model BackupRecord {
  id          String   @id @default(cuid())
  filename    String
  scopeLabel  String
  moduleIds   String   @db.Text   // JSON array, "full" => all
  format      String              // sql | json | csv
  sizeBytes   Int
  createdById String?
  createdAt   DateTime @default(now())
}

model RestoreRecord {
  id          String   @id @default(cuid())
  filename    String
  sourceType  String              // app_sql | app_json | external_sql
  mode        String              // full | modules
  safetyBackup String?            // filename of pre-restore backup
  status      String              // staged | validated | completed | failed | rolled_back
  message     String?  @db.Text
  createdById String?
  createdAt   DateTime @default(now())
}
```

## 8. UI

New sidebar item **Backup** (icon Database, visible with `system.backup` or `system.restore`),
page with two tabs:

- **Backup tab:** module checkbox grid + "Full database" shortcut, format picker
  (SQL / JSON / CSV), Create button, list table (date, scope, format, size, by,
  Download, Delete), retention note.
- **Restore tab** (danger styling): upload dropzone → preview card → typed confirm →
  execute with progress → result + link to safety backup.

## 9. Retention & storage

- `backup.keep_days` in SystemSetting (default 14); pruned on each create.
- Staged restore uploads deleted after execute or 24h.
- Disk guard: refuse creation if free space < 2× estimated size.

## 10. Verification checklist

- [ ] Full SQL backup downloads, `gunzip -t` passes
- [ ] Restore full SQL into a scratch MariaDB container → row counts match source
- [ ] Module-only backup contains exactly the selected tables
- [ ] JSON backup restores atomically; induced mid-restore error leaves DB untouched
- [ ] Third-party dump (home export) accepted, previewed, restorable
- [ ] UTF-16 file rejected with actionable message
- [ ] Unauthorized role gets 403 on every endpoint
- [ ] AuditLog rows written for create / download / restore

## 11. Build phases

1. Exporter lib (registry, SQL/JSON/CSV writers, gzip) — ½ day
2. API + permissions + migration + seed grant — ½ day
3. Backup UI tab — ½ day
4. Restore: validator, staging, atomic executor, preview/execute APIs — ½–1 day
5. Restore UI tab + maintenance mode — ½ day
6. Verification (scratch restore, security, audit) — ½ day

## 12. Out of scope (v1)

- Scheduled backups (host task can call the API later)
- Off-site/cloud sync
- CSV import
- Per-row / partial-table restore
- Multi-tenant or cross-database selection

---

## 13. Implementation notes (as built)

- Exporter: `src/lib/backup.ts` (snapshot via Prisma `RepeatableRead`, SQL/JSON/CSV writers,
  filename = `backup-<scope>-<yyyymmdd-HHMMSSmmm>.<ext>`).
- Restore engine: `src/lib/restore.ts` — decodes gzip/plain, rejects UTF-16/binary,
  previews tables/rows, and executes through a direct `mariadb` connection
  (`multipleStatements`) because the app image has no DB CLI.
- App-generated restores run inside a transaction (rollback on error). External dumps
  may contain DDL, so they are flagged and require an extra acknowledgement.
- Blocked in external dumps: `DROP/CREATE DATABASE`, user/grant statements,
  `SET GLOBAL`, `LOAD DATA`, `INTO OUTFILE/DUMPFILE`, `SHUTDOWN`.
- A full safety backup (`backup-full-<stamp>.sql.gz`) is created before every execute.
- Restoring a full backup also replaces `AuditLog` with the older rows; the preview
  warns about this.
- Tested on the live DB: full JSON restore (21 tables / 1,373 rows), external SQL
  restore, UTF-16 rejection, download/delete, and row-count verification.

