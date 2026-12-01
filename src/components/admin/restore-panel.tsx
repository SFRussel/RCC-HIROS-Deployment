"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileWarning,
  Loader2,
  RotateCcw,
  Upload,
} from "lucide-react";
import { apiFetch } from "@/lib/api-client";

// ═══════════════════════════════════════════════════════════════
// Restore panel — upload → preview → typed confirm → execute
// ═══════════════════════════════════════════════════════════════

interface PreviewTable {
  name: string;
  rows: number;
}

interface Preview {
  sourceType: "app_sql" | "app_json" | "external_sql";
  external: boolean;
  generatedAt: string | null;
  scope: string | null;
  appVersion: string | null;
  tables: PreviewTable[];
  rowCount: number;
  warnings: string[];
}

interface RestoreRow {
  id: string;
  filename: string;
  sourceType: string;
  mode: string;
  safetyBackup: string | null;
  status: string;
  createdAt: string;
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

export function RestorePanel() {
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [restoreId, setRestoreId] = useState<string | null>(null);
  const [confirmText, setConfirmText] = useState("");
  const [ackExternal, setAckExternal] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ safetyBackup: string; tables: number } | null>(null);
  const [history, setHistory] = useState<RestoreRow[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(true);

  const loadHistory = useCallback(async () => {
    setLoadingHistory(true);
    try {
      const data = await apiFetch<{ restores: RestoreRow[] }>("/api/system/restores");
      setHistory(data.restores ?? []);
    } catch {
      // history is non-critical
    } finally {
      setLoadingHistory(false);
    }
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  async function upload() {
    if (!file) return;
    setUploading(true);
    setError(null);
    setResult(null);
    setPreview(null);
    setRestoreId(null);
    setConfirmText("");
    setAckExternal(false);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const data = await apiFetch<{ restore: RestoreRow; preview: Preview }>(
        "/api/system/restores",
        { method: "POST", body: fd, skipJsonHeader: true }
      );
      setPreview(data.preview);
      setRestoreId(data.restore.id);
      void loadHistory();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed.");
    } finally {
      setUploading(false);
    }
  }

  async function execute() {
    if (!restoreId) return;
    setExecuting(true);
    setError(null);
    try {
      const data = await apiFetch<{
        safetyBackup: string;
        tablesUsed: string[];
      }>(`/api/system/restores/${restoreId}/execute`, {
        method: "POST",
        body: JSON.stringify({
          confirm: confirmText,
          acknowledgeExternal: ackExternal,
        }),
      });
      setResult({
        safetyBackup: data.safetyBackup,
        tables: data.tablesUsed.length,
      });
      setPreview(null);
      setFile(null);
      setRestoreId(null);
      setConfirmText("");
      void loadHistory();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Restore failed.");
      void loadHistory();
    } finally {
      setExecuting(false);
    }
  }

  const canExecute =
    !!restoreId &&
    confirmText.trim().toUpperCase() === "RESTORE" &&
    (!preview?.external || ackExternal);

  return (
    <div className="space-y-4">
      {result && (
        <div className="bg-green-50 border border-green-200 rounded-md p-4 text-sm text-green-800">
          <p className="flex items-center gap-2 font-semibold">
            <CheckCircle2 className="h-4 w-4" /> Restore completed
          </p>
          <p className="mt-1">
            {result.tables} table(s) restored. A safety backup of the previous data was
            saved as <code className="font-mono">{result.safetyBackup}</code> — you can
            restore it from the Backup tab if needed.
          </p>
        </div>
      )}

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-md p-3 text-sm text-rcc-error">
          {error}
        </div>
      )}

      <div className="bg-amber-50 border border-amber-200 rounded-md p-4 text-sm text-amber-900">
        <p className="flex items-center gap-2 font-semibold">
          <AlertTriangle className="h-4 w-4" /> Restoring replaces live data
        </p>
        <p className="mt-1 text-amber-800">
          A full safety backup is taken automatically first. App-generated backups are
          restored atomically (all-or-nothing). CSV bundles cannot be restored.
        </p>
      </div>

      {/* Upload */}
      <div className="bg-rcc-surface rounded-lg border border-rcc-border p-5 space-y-3">
        <h2 className="text-sm font-semibold text-rcc-text-primary">
          1 · Choose a backup file
        </h2>
        <input
          type="file"
          accept=".gz,.sql,.json,.tgz,application/gzip,application/sql,application/json"
          onChange={(e) => {
            setFile(e.target.files?.[0] ?? null);
            setPreview(null);
            setRestoreId(null);
            setResult(null);
            setError(null);
          }}
          className="block w-full text-sm text-rcc-text-secondary file:mr-3 file:rounded-md file:border-0 file:bg-rcc-primary file:px-4 file:py-2 file:text-sm file:font-semibold file:text-rcc-primary-foreground hover:file:bg-rcc-primary/90"
        />
        <p className="text-xs text-rcc-text-muted">
          Accepts RCC-HIROS .sql.gz / .json.gz backups and mariadb-dump .sql files.
          UTF-16 files are rejected with an explanation.
        </p>
        <button
          onClick={() => void upload()}
          disabled={!file || uploading}
          className="inline-flex items-center gap-2 bg-rcc-primary text-rcc-primary-foreground px-4 py-2 rounded-md text-sm font-semibold hover:bg-rcc-primary/90 transition-colors disabled:opacity-50"
        >
          {uploading ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" /> Reading file…
            </>
          ) : (
            <>
              <Upload className="h-4 w-4" /> Upload & preview
            </>
          )}
        </button>
      </div>

      {/* Preview */}
      {preview && (
        <div className="bg-rcc-surface rounded-lg border border-rcc-border p-5 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-rcc-text-primary">
              2 · Review what will be restored
            </h2>
            <span
              className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-semibold border uppercase ${
                preview.external
                  ? "bg-amber-50 text-amber-700 border-amber-300"
                  : "bg-rcc-accent/10 text-rcc-accent border-rcc-accent/20"
              }`}
            >
              {preview.external ? "External dump" : "App backup"}
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
            <div>
              <p className="text-[11px] uppercase text-rcc-text-muted">Type</p>
              <p className="font-medium text-rcc-text-primary">{preview.sourceType}</p>
            </div>
            <div>
              <p className="text-[11px] uppercase text-rcc-text-muted">Created</p>
              <p className="font-medium text-rcc-text-primary">
                {preview.generatedAt ? formatDate(preview.generatedAt) : "unknown"}
              </p>
            </div>
            <div>
              <p className="text-[11px] uppercase text-rcc-text-muted">Scope</p>
              <p className="font-medium text-rcc-text-primary">
                {preview.scope ?? "—"}
              </p>
            </div>
            <div>
              <p className="text-[11px] uppercase text-rcc-text-muted">Rows</p>
              <p className="font-medium text-rcc-text-primary">
                {preview.rowCount.toLocaleString()}
              </p>
            </div>
          </div>

          {preview.warnings.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-md p-3 text-xs text-amber-900 space-y-1">
              {preview.warnings.map((w, i) => (
                <p key={i} className="flex items-start gap-1.5">
                  <FileWarning className="h-3.5 w-3.5 shrink-0 mt-0.5" /> {w}
                </p>
              ))}
            </div>
          )}

          <div className="max-h-48 overflow-y-auto rounded-md border border-rcc-border">
            <table className="w-full text-xs">
              <thead className="bg-rcc-bg text-rcc-text-muted sticky top-0">
                <tr>
                  <th className="text-left px-3 py-2 font-semibold">Table</th>
                  <th className="text-right px-3 py-2 font-semibold">Rows</th>
                </tr>
              </thead>
              <tbody>
                {preview.tables.map((t) => (
                  <tr key={t.name} className="border-t border-rcc-border">
                    <td className="px-3 py-1.5 font-mono text-rcc-text-secondary">
                      {t.name}
                    </td>
                    <td className="px-3 py-1.5 text-right text-rcc-text-secondary">
                      {t.rows.toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Confirm */}
          <div className="border-t border-rcc-border pt-3 space-y-3">
            <h3 className="text-sm font-semibold text-rcc-text-primary">
              3 · Confirm restore
            </h3>
            {preview.external && (
              <label className="flex items-start gap-2 text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-md p-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={ackExternal}
                  onChange={(e) => setAckExternal(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-amber-600"
                />
                <span>
                  I understand this is an external dump. It may drop/recreate tables and
                  is not fully atomic. The automatic safety backup is my undo point.
                </span>
              </label>
            )}
            <div className="flex flex-col sm:flex-row gap-2 sm:items-center">
              <input
                type="text"
                value={confirmText}
                onChange={(e) => setConfirmText(e.target.value)}
                placeholder='Type "RESTORE" to confirm'
                className="flex-1 px-3 py-2 bg-rcc-bg border border-rcc-border rounded-md text-sm text-rcc-text-primary focus:outline-none focus:ring-2 focus:ring-rcc-accent/40"
              />
              <button
                onClick={() => void execute()}
                disabled={!canExecute || executing}
                className="inline-flex items-center justify-center gap-2 bg-red-600 text-white px-4 py-2 rounded-md text-sm font-semibold hover:bg-red-700 transition-colors disabled:opacity-50"
              >
                {executing ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" /> Restoring…
                  </>
                ) : (
                  <>
                    <RotateCcw className="h-4 w-4" /> Restore now
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* History */}
      <div className="bg-rcc-surface rounded-lg border border-rcc-border overflow-hidden">
        <div className="px-5 py-3 border-b border-rcc-border">
          <h2 className="text-sm font-semibold text-rcc-text-primary">
            Restore history
          </h2>
        </div>
        {loadingHistory ? (
          <div className="p-6 text-center text-sm text-rcc-text-muted">Loading…</div>
        ) : history.length === 0 ? (
          <div className="p-6 text-center text-sm text-rcc-text-muted">
            No restores yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-rcc-bg text-xs uppercase text-rcc-text-muted">
                <tr>
                  <th className="text-left px-4 py-2 font-semibold">Date</th>
                  <th className="text-left px-4 py-2 font-semibold">Status</th>
                  <th className="text-left px-4 py-2 font-semibold">Source</th>
                  <th className="text-left px-4 py-2 font-semibold">Safety backup</th>
                </tr>
              </thead>
              <tbody>
                {history.map((r) => (
                  <tr key={r.id} className="border-t border-rcc-border">
                    <td className="px-4 py-2.5 text-rcc-text-secondary whitespace-nowrap">
                      {formatDate(r.createdAt)}
                    </td>
                    <td className="px-4 py-2.5">
                      <span
                        className={`inline-flex px-2 py-0.5 rounded text-[10px] font-semibold uppercase ${
                          r.status === "completed"
                            ? "bg-green-50 text-green-700"
                            : r.status === "failed"
                              ? "bg-red-50 text-rcc-error"
                              : "bg-rcc-bg text-rcc-text-muted"
                        }`}
                      >
                        {r.status}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-rcc-text-secondary">
                      {r.sourceType} · {r.mode}
                    </td>
                    <td className="px-4 py-2.5 text-xs font-mono text-rcc-text-muted">
                      {r.safetyBackup ?? "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
