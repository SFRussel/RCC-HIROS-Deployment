"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Database,
  Download,
  Trash2,
  Loader2,
  ShieldCheck,
  FileArchive,
  FileJson,
  FileText,
  RefreshCw,
} from "lucide-react";
import { apiFetch, getToken } from "@/lib/api-client";
import { usePermissions } from "@/hooks/use-permissions";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { RestorePanel } from "@/components/admin/restore-panel";

// ═══════════════════════════════════════════════════════════════
// Backup manager — create / list / download / delete backups
// ═══════════════════════════════════════════════════════════════

type BackupFormat = "sql" | "json" | "csv";

interface BackupModule {
  id: string;
  label: string;
  tables: string[];
  dependsOn?: string[];
}

interface BackupRow {
  id: string;
  filename: string;
  scopeLabel: string;
  moduleIds: string[];
  format: BackupFormat;
  sizeBytes: number;
  tableCount: number;
  rowCount: number;
  createdById: string | null;
  createdAt: string;
}

const FORMAT_META: Record<
  BackupFormat,
  { label: string; hint: string; icon: typeof FileText }
> = {
  sql: {
    label: "SQL dump",
    hint: "Portable database file — restorable with mariadb",
    icon: FileText,
  },
  json: {
    label: "JSON",
    hint: "Structured, app-native backup",
    icon: FileJson,
  },
  csv: {
    label: "CSV bundle",
    hint: "ZIP of one CSV per table (for Excel)",
    icon: FileArchive,
  },
};

function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString("en-PH", {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

export function BackupPage() {
  const { has } = usePermissions();
  const [tab, setTab] = useState<"backup" | "restore">("backup");

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-rcc-text-primary flex items-center gap-2">
            <Database className="h-5 w-5" /> Backup & Restore
          </h1>
          <p className="text-sm text-rcc-text-muted mt-0.5">
            Create downloadable backups, or load an older backup back into the system.
          </p>
        </div>
        <div className="inline-flex rounded-md border border-rcc-border bg-rcc-surface p-1">
          <button
            onClick={() => setTab("backup")}
            className={`px-3 py-1.5 rounded text-sm font-semibold transition-colors ${
              tab === "backup"
                ? "bg-rcc-primary text-rcc-primary-foreground"
                : "text-rcc-text-secondary hover:bg-rcc-bg"
            }`}
          >
            Backup
          </button>
          <button
            onClick={() => setTab("restore")}
            disabled={!has("system.restore")}
            className={`px-3 py-1.5 rounded text-sm font-semibold transition-colors disabled:opacity-40 ${
              tab === "restore"
                ? "bg-red-600 text-white"
                : "text-rcc-text-secondary hover:bg-rcc-bg"
            }`}
          >
            Restore
          </button>
        </div>
      </div>

      {tab === "backup" ? <BackupPanel /> : <RestorePanel />}
    </div>
  );
}

function BackupPanel() {
  const { has } = usePermissions();
  const canManage = has("system.backup");

  const [modules, setModules] = useState<BackupModule[]>([]);
  const [backups, setBackups] = useState<BackupRow[]>([]);
  const [keepDays, setKeepDays] = useState(14);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [selected, setSelected] = useState<string[]>([]);
  const [format, setFormat] = useState<BackupFormat>("sql");
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<BackupRow | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiFetch<{
        backups: BackupRow[];
        modules: BackupModule[];
        keepDays: number;
      }>("/api/system/backups");
      setBackups(data.backups ?? []);
      setModules(data.modules ?? []);
      setKeepDays(data.keepDays ?? 14);
      setSelected((prev) =>
        prev.length > 0 ? prev : (data.modules ?? []).map((m) => m.id)
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load backups.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const allSelected = modules.length > 0 && selected.length === modules.length;

  const includedTables = useMemo(() => {
    const set = new Set<string>();
    const add = (id: string, seen: Set<string>) => {
      if (seen.has(id)) return;
      seen.add(id);
      const mod = modules.find((m) => m.id === id);
      if (!mod) return;
      (mod.dependsOn ?? []).forEach((d) => add(d, seen));
      mod.tables.forEach((t) => set.add(t));
    };
    const seen = new Set<string>();
    selected.forEach((id) => add(id, seen));
    return set.size;
  }, [modules, selected]);

  function toggleModule(id: string) {
    setSelected((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  }

  async function createBackup() {
    if (selected.length === 0) {
      setError("Select at least one module, or choose Full database.");
      return;
    }
    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      const data = await apiFetch<{ backup: BackupRow }>("/api/system/backups", {
        method: "POST",
        body: JSON.stringify({
          scope: allSelected ? "full" : selected,
          format,
        }),
      });
      setNotice(
        `Backup created: ${data.backup.filename} (${formatBytes(data.backup.sizeBytes)})`
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Backup failed.");
    } finally {
      setCreating(false);
    }
  }

  async function download(row: BackupRow) {
    setBusyId(row.id);
    setError(null);
    try {
      const token = getToken();
      const res = await fetch(`/api/system/backups/${row.id}/download`, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(
          (data && typeof data === "object" && "error" in data
            ? String((data as { error: unknown }).error)
            : null) || `Download failed (HTTP ${res.status})`
        );
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = row.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Download failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function removeBackup(row: BackupRow) {
    setBusyId(row.id);
    setError(null);
    try {
      await apiFetch(`/api/system/backups?id=${encodeURIComponent(row.id)}`, {
        method: "DELETE",
      });
      setNotice(`Deleted ${row.filename}`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete failed.");
    } finally {
      setBusyId(null);
      setDeleteTarget(null);
    }
  }

  if (!canManage) {
    return (
      <div className="bg-rcc-surface rounded-lg border border-rcc-border p-8 text-center">
        <ShieldCheck className="h-8 w-8 mx-auto text-rcc-text-muted" />
        <p className="mt-3 text-sm text-rcc-text-muted">
          You do not have permission to manage backups.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <button
          onClick={() => void load()}
          className="inline-flex items-center gap-2 px-3 py-2 rounded-md text-sm font-semibold border border-rcc-border bg-rcc-surface text-rcc-text-secondary hover:bg-rcc-bg transition-colors"
        >
          <RefreshCw className="h-4 w-4" /> Refresh
        </button>
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-md p-3 text-sm text-rcc-error">
          {error}
        </div>
      )}
      {notice && (
        <div className="bg-green-50 border border-green-200 rounded-md p-3 text-sm text-green-700">
          {notice}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Scope */}
        <div className="lg:col-span-2 bg-rcc-surface rounded-lg border border-rcc-border p-5">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-rcc-text-primary">
              What to capture
            </h2>
            <button
              type="button"
              onClick={() =>
                setSelected(allSelected ? [] : modules.map((m) => m.id))
              }
              className="text-xs font-semibold text-rcc-accent hover:underline"
            >
              {allSelected ? "Clear all" : "Select all (full database)"}
            </button>
          </div>

          <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-2">
            {modules.map((m) => {
              const checked = selected.includes(m.id);
              return (
                <label
                  key={m.id}
                  className={`flex items-start gap-2 rounded-md border p-3 cursor-pointer transition-colors ${
                    checked
                      ? "border-rcc-accent/50 bg-rcc-accent/5"
                      : "border-rcc-border hover:bg-rcc-bg"
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleModule(m.id)}
                    className="mt-0.5 h-4 w-4 accent-rcc-primary"
                  />
                  <span>
                    <span className="block text-sm font-medium text-rcc-text-primary">
                      {m.label}
                    </span>
                    <span className="block text-[11px] text-rcc-text-muted">
                      {m.tables.join(", ")}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>

          <p className="mt-3 text-xs text-rcc-text-muted">
            {allSelected
              ? "Full database — every application table."
              : `${selected.length} module(s) selected, ${includedTables} table(s) after including required parent tables.`}
          </p>
        </div>

        {/* Format + create */}
        <div className="bg-rcc-surface rounded-lg border border-rcc-border p-5 space-y-3">
          <h2 className="text-sm font-semibold text-rcc-text-primary">Format</h2>
          {(Object.keys(FORMAT_META) as BackupFormat[]).map((f) => {
            const meta = FORMAT_META[f];
            const Icon = meta.icon;
            return (
              <label
                key={f}
                className={`flex items-start gap-2 rounded-md border p-3 cursor-pointer transition-colors ${
                  format === f
                    ? "border-rcc-accent/50 bg-rcc-accent/5"
                    : "border-rcc-border hover:bg-rcc-bg"
                }`}
              >
                <input
                  type="radio"
                  name="format"
                  checked={format === f}
                  onChange={() => setFormat(f)}
                  className="mt-0.5 h-4 w-4 accent-rcc-primary"
                />
                <span className="flex-1">
                  <span className="flex items-center gap-1.5 text-sm font-medium text-rcc-text-primary">
                    <Icon className="h-3.5 w-3.5" /> {meta.label}
                  </span>
                  <span className="block text-[11px] text-rcc-text-muted">
                    {meta.hint}
                  </span>
                </span>
              </label>
            );
          })}

          <button
            onClick={() => void createBackup()}
            disabled={creating || selected.length === 0}
            className="w-full inline-flex items-center justify-center gap-2 bg-rcc-primary text-rcc-primary-foreground px-4 py-2 rounded-md text-sm font-semibold hover:bg-rcc-primary/90 transition-colors disabled:opacity-50"
          >
            {creating ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" /> Creating…
              </>
            ) : (
              <>
                <Database className="h-4 w-4" /> Create backup
              </>
            )}
          </button>
          <p className="text-[11px] text-rcc-text-muted">
            Saved on the server and kept {keepDays} day{keepDays === 1 ? "" : "s"}.
            Backups include password hashes — store downloads securely.
          </p>
        </div>
      </div>

      {/* List */}
      <div className="bg-rcc-surface rounded-lg border border-rcc-border overflow-hidden">
        <div className="px-5 py-3 border-b border-rcc-border">
          <h2 className="text-sm font-semibold text-rcc-text-primary">
            Existing backups
          </h2>
        </div>
        {loading ? (
          <div className="p-8 text-center text-sm text-rcc-text-muted">
            Loading backups…
          </div>
        ) : backups.length === 0 ? (
          <div className="p-8 text-center text-sm text-rcc-text-muted">
            No backups yet. Create one above.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-rcc-bg text-xs uppercase text-rcc-text-muted">
                <tr>
                  <th className="text-left px-4 py-2 font-semibold">Created</th>
                  <th className="text-left px-4 py-2 font-semibold">Scope</th>
                  <th className="text-left px-4 py-2 font-semibold">Format</th>
                  <th className="text-right px-4 py-2 font-semibold">Size</th>
                  <th className="text-right px-4 py-2 font-semibold">Rows</th>
                  <th className="text-right px-4 py-2 font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody>
                {backups.map((row) => (
                  <tr key={row.id} className="border-t border-rcc-border">
                    <td className="px-4 py-3 text-rcc-text-primary whitespace-nowrap">
                      {formatDate(row.createdAt)}
                    </td>
                    <td className="px-4 py-3 text-rcc-text-secondary">
                      {row.scopeLabel}
                      <span className="block text-[11px] text-rcc-text-muted">
                        {row.tableCount} tables
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-semibold bg-rcc-accent/10 text-rcc-accent border border-rcc-accent/20 uppercase">
                        {row.format}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right text-rcc-text-secondary whitespace-nowrap">
                      {formatBytes(row.sizeBytes)}
                    </td>
                    <td className="px-4 py-3 text-right text-rcc-text-secondary">
                      {row.rowCount.toLocaleString()}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1">
                        <button
                          onClick={() => void download(row)}
                          disabled={busyId === row.id}
                          className="p-1.5 rounded-md text-rcc-text-secondary hover:bg-rcc-bg hover:text-rcc-primary transition-colors disabled:opacity-50"
                          title="Download"
                          aria-label="Download backup"
                        >
                          {busyId === row.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Download className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          onClick={() => setDeleteTarget(row)}
                          disabled={busyId === row.id}
                          className="p-1.5 rounded-md text-rcc-text-secondary hover:bg-red-50 hover:text-rcc-error transition-colors disabled:opacity-50"
                          title="Delete"
                          aria-label="Delete backup"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={!!deleteTarget}
        title="Delete this backup?"
        message={
          deleteTarget
            ? `${deleteTarget.filename} will be removed from the server. This cannot be undone.`
            : ""
        }
        variant="danger"
        confirmLabel="Delete"
        onConfirm={() => (deleteTarget ? void removeBackup(deleteTarget) : undefined)}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}
