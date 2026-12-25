import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  KeyRound,
  Link2,
  ListTree,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  WifiOff,
  Wrench,
  XCircle,
} from 'lucide-react';
import {
  repairD1SchemaAndVerify,
  runD1SchemaDiagnostics,
  type DiagnosticSeverity,
  type SchemaDiagnosticReport,
  type SchemaTableDiagnostic,
} from '../services/schemaDiagnosticsService';

interface Props {
  isOffline: boolean;
  canRepair: boolean;
}

type TableFilter = 'all' | 'issues' | 'healthy';

function SeverityBadge({ status, label }: { status: DiagnosticSeverity; label?: string }) {
  const styles =
    status === 'pass'
      ? 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-700/40'
      : status === 'warning'
        ? 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-700/40'
        : 'bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-700/40';
  const text = label || (status === 'pass' ? 'Valid' : status === 'warning' ? 'Warning' : 'Error');
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-xs font-bold ${styles}`}>
      {status === 'pass' ? (
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
      ) : status === 'warning' ? (
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
      ) : (
        <XCircle className="w-3.5 h-3.5 shrink-0" />
      )}
      {text}
    </span>
  );
}

function summarizeTableIssues(table: SchemaTableDiagnostic): number {
  let count = 0;
  if (!table.exists) return 1;
  count += table.missingColumns.length;
  count += table.legacyDriftIssues.length;
  count += table.constraints.filter((c) => c.status !== 'pass').length;
  count += table.foreignKeys.filter((f) => f.status !== 'pass').length;
  count += table.indexes.filter((ix) => ix.status !== 'pass').length;
  if (table.orphanCount > 0) count += 1;
  return count;
}

export default function D1SchemaDiagnosticsPanel({ isOffline, canRepair }: Props) {
  const [report, setReport] = useState<SchemaDiagnosticReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [filter, setFilter] = useState<TableFilter>('all');
  const [expandedTables, setExpandedTables] = useState<Set<string>>(new Set());

  const applyReportDefaults = (next: SchemaDiagnosticReport) => {
    setReport(next);
    const problemTables = next.tables.filter((t) => t.status !== 'pass').map((t) => t.name);
    setExpandedTables(new Set(problemTables));
    setFilter(problemTables.length > 0 ? 'issues' : 'all');
  };

  const handleRunDiagnostics = async () => {
    if (isOffline) {
      setErrorMsg('An active internet connection is required to inspect the live Cloudflare D1 schema.');
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    setCopied(false);
    try {
      const res = await runD1SchemaDiagnostics();
      if (!res.ok || !res.report) {
        if (res.noBackend) {
          setErrorMsg('Cloud Worker backend is not reachable on this URL. Configure VITE_CLOUD_API_URL or deploy the Worker.');
        } else if (res.status === 404) {
          setErrorMsg('Diagnostic route not found on the live Worker yet. Redeploy workers/index.ts to Cloudflare Workers.');
        } else if (res.authFailure || res.status === 401) {
          setErrorMsg('Sign in online as an Admin or Head Teacher to run D1 schema diagnostics.');
        } else if (res.status === 403) {
          setErrorMsg('Only Administrators and Head Teachers can run D1 schema validation.');
        } else {
          setErrorMsg(res.error || 'Could not inspect the D1 database schema.');
        }
        return;
      }
      applyReportDefaults(res.report);
    } finally {
      setLoading(false);
    }
  };

  const handleRepairSchema = async () => {
    if (isOffline) {
      setErrorMsg('Schema repair requires an active online connection.');
      return;
    }
    if (!canRepair) return;
    setRepairing(true);
    setErrorMsg(null);
    setCopied(false);
    try {
      const res = await repairD1SchemaAndVerify();
      if (!res.ok || !res.report) {
        setErrorMsg(res.error || 'Schema repair could not complete.');
        return;
      }
      applyReportDefaults(res.report);
      if (res.report.repairError) {
        setErrorMsg(`Repair completed with warning: ${res.report.repairError}`);
      }
    } finally {
      setRepairing(false);
    }
  };

  const handleCopyReport = async () => {
    if (!report) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      setErrorMsg('Could not copy report to clipboard on this browser.');
    }
  };

  const toggleTable = (name: string) => {
    setExpandedTables((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const visibleTables = useMemo(() => {
    if (!report) return [];
    if (filter === 'issues') return report.tables.filter((t) => t.status !== 'pass');
    if (filter === 'healthy') return report.tables.filter((t) => t.status === 'pass');
    return report.tables;
  }, [report, filter]);

  const busy = loading || repairing;

  return (
    <section className="card p-5 space-y-5" aria-labelledby="d1-diagnostics-heading">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-blue-50 dark:bg-blue-500/15 text-primary flex items-center justify-center shrink-0">
            <Database className="w-5 h-5" />
          </div>
          <div>
            <h3
              id="d1-diagnostics-heading"
              className="text-lg font-black text-[#111111] dark:text-white tracking-tight"
            >
              D1 Schema Validation Diagnostic
            </h3>
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Inspects all 15 core tables, constraints, foreign keys, live orphan references, and indexes against expected models (read-only metadata; no learner data exposed).
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {report && (
            <button
              type="button"
              onClick={handleCopyReport}
              disabled={busy}
              className="btn-secondary text-xs flex items-center gap-1.5 disabled:opacity-50"
            >
              <Copy className="w-3.5 h-3.5" />
              {copied ? 'Copied Report' : 'Copy JSON'}
            </button>
          )}
          {canRepair && report && report.overallStatus !== 'healthy' && (
            <button
              type="button"
              onClick={handleRepairSchema}
              disabled={busy || isOffline}
              className="px-3.5 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold flex items-center gap-1.5 disabled:opacity-50 cursor-pointer transition-colors"
            >
              <Wrench className={`w-3.5 h-3.5 ${repairing ? 'animate-spin' : ''}`} />
              {repairing ? 'Repairing...' : 'Auto-Repair Schema'}
            </button>
          )}
          <button
            type="button"
            onClick={handleRunDiagnostics}
            disabled={busy || isOffline}
            className="btn-primary text-xs flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {isOffline ? 'Needs internet' : loading ? 'Inspecting D1...' : report ? 'Re-run Validation' : 'Run Validation'}
          </button>
        </div>
      </div>

      {/* Offline / Error States */}
      {isOffline && (
        <div className="p-3.5 rounded-xl border border-amber-200 dark:border-amber-700/40 bg-amber-50/70 dark:bg-amber-950/20 text-amber-900 dark:text-amber-200 text-sm flex items-center gap-2.5">
          <WifiOff className="w-4 h-4 shrink-0" />
          <span>Device is offline. Connect to the internet to run live Cloudflare D1 schema checks.</span>
        </div>
      )}

      {errorMsg && (
        <div className="p-3.5 rounded-xl border border-rose-200 dark:border-rose-700/40 bg-rose-50 dark:bg-rose-950/25 text-rose-800 dark:text-rose-200 text-sm font-semibold flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Empty State */}
      {!report && !loading && !errorMsg && (
        <div className="p-6 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 text-center space-y-2">
          <p className="text-sm font-bold text-slate-800 dark:text-slate-200">
            No diagnostic scan run yet in this session.
          </p>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Click <strong>Run Validation</strong> to verify tables, primary/UNIQUE/CHECK/NOT NULL constraints, foreign keys, and indexes before troubleshooting sync errors.
          </p>
        </div>
      )}

      {/* Report Content */}
      {report && (
        <div className="space-y-4">
          {/* Overall Status Bar */}
          <div
            className={`p-4 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
              report.overallStatus === 'healthy'
                ? 'bg-emerald-50/70 border-emerald-200 dark:bg-emerald-950/25 dark:border-emerald-700/40'
                : report.overallStatus === 'warning'
                  ? 'bg-amber-50/70 border-amber-200 dark:bg-amber-950/25 dark:border-amber-700/40'
                  : 'bg-rose-50/70 border-rose-200 dark:bg-rose-950/25 dark:border-rose-700/40'
            }`}
          >
            <div className="flex items-start gap-3">
              {report.overallStatus === 'healthy' ? (
                <ShieldCheck className="w-5 h-5 text-emerald-700 dark:text-emerald-300 shrink-0 mt-0.5" />
              ) : (
                <ShieldAlert
                  className={`w-5 h-5 shrink-0 mt-0.5 ${
                    report.overallStatus === 'warning'
                      ? 'text-amber-700 dark:text-amber-300'
                      : 'text-rose-700 dark:text-rose-300'
                  }`}
                />
              )}
              <div>
                <p className="text-sm font-black text-[#111111] dark:text-white">
                  {report.overallStatus === 'healthy'
                    ? 'D1 Schema Verified — Healthy'
                    : report.overallStatus === 'warning'
                      ? `Schema Warnings Found (${report.summary.warnings})`
                      : `Schema Errors Detected (${report.summary.errors} error(s), ${report.summary.warnings} warning(s))`}
                </p>
                <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
                  Checked {new Date(report.checkedAt).toLocaleString()} &middot; {report.latencyMs} ms &middot;{' '}
                  {report.d1CallsUsed} D1 round-trip(s)
                  {report.foreignKeysEnforced !== null && (
                    <> &middot; FK enforcement: <strong>{report.foreignKeysEnforced ? 'ON' : 'OFF'}</strong></>
                  )}
                  {report.repairAttempted && <> &middot; Post-repair scan</>}
                </p>
              </div>
            </div>
            <SeverityBadge
              status={report.overallStatus === 'healthy' ? 'pass' : report.overallStatus === 'warning' ? 'warning' : 'error'}
              label={report.overallStatus === 'healthy' ? 'All Valid' : report.overallStatus === 'warning' ? 'Review' : 'Action Needed'}
            />
          </div>

          {/* Summary KPI Grid */}
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2.5">
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/70 bg-slate-50/70 dark:bg-slate-800/40">
              <p className="text-xs font-bold text-slate-500 dark:text-slate-400">Tables</p>
              <p className="text-lg font-black text-[#111111] dark:text-white mt-0.5">
                {report.summary.presentTables}/{report.summary.expectedTables}
              </p>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/70 bg-slate-50/70 dark:bg-slate-800/40">
              <p className="text-xs font-bold text-slate-500 dark:text-slate-400">Missing Cols</p>
              <p className={`text-lg font-black mt-0.5 ${report.summary.missingColumns > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-[#111111] dark:text-white'}`}>
                {report.summary.missingColumns}
              </p>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/70 bg-slate-50/70 dark:bg-slate-800/40">
              <p className="text-xs font-bold text-slate-500 dark:text-slate-400">Constraints</p>
              <p className={`text-lg font-black mt-0.5 ${report.summary.constraintIssues > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
                {report.summary.constraintIssues === 0 ? 'OK' : `${report.summary.constraintIssues} issue(s)`}
              </p>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/70 bg-slate-50/70 dark:bg-slate-800/40">
              <p className="text-xs font-bold text-slate-500 dark:text-slate-400">Foreign Keys</p>
              <p className={`text-lg font-black mt-0.5 ${report.summary.foreignKeyViolations > 0 ? 'text-rose-600 dark:text-rose-400' : report.summary.foreignKeyIssues > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
                {report.summary.foreignKeyIssues === 0 ? 'OK' : `${report.summary.foreignKeyIssues} issue(s)`}
              </p>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/70 bg-slate-50/70 dark:bg-slate-800/40">
              <p className="text-xs font-bold text-slate-500 dark:text-slate-400">Indexes</p>
              <p className={`text-lg font-black mt-0.5 ${report.summary.indexIssues > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
                {report.summary.indexIssues === 0 ? 'OK' : `${report.summary.indexIssues} issue(s)`}
              </p>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-700/70 bg-slate-50/70 dark:bg-slate-800/40">
              <p className="text-xs font-bold text-slate-500 dark:text-slate-400">Legacy Drift</p>
              <p className={`text-lg font-black mt-0.5 ${report.summary.legacyDriftTables > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
                {report.summary.legacyDriftTables === 0 ? 'None' : `${report.summary.legacyDriftTables} table(s)`}
              </p>
            </div>
          </div>

          {/* Recommendations */}
          {report.recommendations.length > 0 && (
            <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/60 space-y-1.5">
              <p className="text-xs font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Diagnostic Guidance
              </p>
              <ul className="list-disc pl-5 space-y-1 text-sm text-slate-700 dark:text-slate-200">
                {report.recommendations.map((rec, idx) => (
                  <li key={idx}>{rec}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Live Orphan Foreign-Key Violations */}
          {report.orphanViolations.length > 0 && (
            <div className="p-4 rounded-xl border border-rose-200 dark:border-rose-700/40 bg-rose-50/50 dark:bg-rose-950/20 space-y-2">
              <p className="text-sm font-black text-rose-800 dark:text-rose-200">
                Orphaned Foreign-Key References ({report.summary.foreignKeyViolations})
              </p>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-rose-200 dark:border-rose-800 text-rose-900 dark:text-rose-200">
                      <th className="py-1.5 pr-4 font-bold">Child Table</th>
                      <th className="py-1.5 pr-4 font-bold">Referenced Parent</th>
                      <th className="py-1.5 font-bold text-right">Orphan Count</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-rose-100 dark:divide-rose-900/40 text-slate-800 dark:text-slate-200">
                    {report.orphanViolations.map((v, i) => (
                      <tr key={i}>
                        <td className="py-1.5 pr-4 font-mono">{v.table}</td>
                        <td className="py-1.5 pr-4 font-mono">{v.parentTable}</td>
                        <td className="py-1.5 font-bold text-right">{v.count}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Filter Tabs */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex flex-wrap gap-2">
              {(
                [
                  { id: 'all', label: `All Tables (${report.tables.length})` },
                  { id: 'issues', label: `Issues Only (${report.tables.filter((t) => t.status !== 'pass').length})` },
                  { id: 'healthy', label: `Healthy (${report.tables.filter((t) => t.status === 'pass').length})` },
                ] as Array<{ id: TableFilter; label: string }>
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setFilter(f.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-colors ${
                    filter === f.id
                      ? 'bg-primary text-white'
                      : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          {/* Per-Table Detailed List */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden divide-y divide-slate-200 dark:divide-slate-700/80">
            {visibleTables.length === 0 ? (
              <div className="p-6 text-center text-sm text-slate-500 dark:text-slate-400">
                No tables match this filter.
              </div>
            ) : (
              visibleTables.map((table) => {
                const isOpen = expandedTables.has(table.name);
                const issueCount = summarizeTableIssues(table);
                return (
                  <div key={table.name} className="bg-white dark:bg-slate-900/40">
                    <button
                      type="button"
                      onClick={() => toggleTable(table.name)}
                      className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors cursor-pointer"
                      aria-expanded={isOpen}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        {isOpen ? (
                          <ChevronDown className="w-4 h-4 text-slate-500 shrink-0" />
                        ) : (
                          <ChevronRight className="w-4 h-4 text-slate-500 shrink-0" />
                        )}
                        <span className="font-mono text-sm font-bold text-[#111111] dark:text-white truncate">
                          {table.name}
                        </span>
                        <span className="text-xs text-slate-500 dark:text-slate-400 hidden sm:inline">
                          {table.exists ? `${table.columnCount} cols` : 'missing'}
                          {table.indexes.length > 0 ? ` · ${table.indexes.length} idx` : ''}
                          {table.foreignKeys.length > 0 ? ` · ${table.foreignKeys.length} FK` : ''}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {issueCount > 0 && (
                          <span className="text-xs font-bold text-slate-600 dark:text-slate-300">
                            {issueCount} finding(s)
                          </span>
                        )}
                        <SeverityBadge status={table.status} />
                      </div>
                    </button>

                    {isOpen && (
                      <div className="px-4 pb-4 pt-2 border-t border-slate-100 dark:border-slate-800 space-y-4 text-xs">
                        {!table.exists && (
                          <p className="text-sm font-semibold text-rose-700 dark:text-rose-300">
                            Table is missing from Cloudflare D1. Expected columns: {table.missingColumns.join(', ')}.
                          </p>
                        )}

                        {table.legacyDriftIssues.length > 0 && (
                          <div className="p-3 rounded-lg border border-rose-200 dark:border-rose-700/40 bg-rose-50/60 dark:bg-rose-950/20 space-y-1">
                            <p className="font-bold text-rose-800 dark:text-rose-200">Legacy Schema Drift</p>
                            {table.legacyDriftIssues.map((issue, idx) => (
                              <p key={idx} className="text-rose-700 dark:text-rose-300">{issue}</p>
                            ))}
                          </div>
                        )}

                        {table.missingColumns.length > 0 && table.exists && (
                          <div className="p-3 rounded-lg border border-rose-200 dark:border-rose-700/40 bg-rose-50/60 dark:bg-rose-950/20">
                            <p className="font-bold text-rose-800 dark:text-rose-200 mb-1">Missing Columns</p>
                            <p className="font-mono text-rose-700 dark:text-rose-300">
                              {table.missingColumns.join(', ')}
                            </p>
                          </div>
                        )}

                        {table.constraints.length > 0 && (
                          <div className="space-y-1.5">
                            <p className="font-black text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                              <KeyRound className="w-3.5 h-3.5" /> Constraints ({table.constraints.length})
                            </p>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                              {table.constraints.map((c, idx) => (
                                <div
                                  key={idx}
                                  className="p-2.5 rounded-lg border border-slate-200 dark:border-slate-700/70 bg-slate-50/60 dark:bg-slate-800/30 space-y-1"
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="font-mono font-bold text-slate-800 dark:text-slate-100 truncate">
                                      {c.target}
                                    </span>
                                    <SeverityBadge status={c.status} />
                                  </div>
                                  <p className="text-slate-600 dark:text-slate-400">
                                    Expected: {c.expected} &middot; Actual: {c.actual}
                                  </p>
                                  {c.message && (
                                    <p className="text-rose-700 dark:text-rose-300 font-semibold">{c.message}</p>
                                  )}
                                </div>
                              ))}
                            </div>
                          </div>
                        )}

                        {table.foreignKeys.length > 0 && (
                          <div className="space-y-1.5">
                            <p className="font-black text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                              <Link2 className="w-3.5 h-3.5" /> Foreign Keys ({table.foreignKeys.length})
                              {table.orphanCount > 0 && (
                                <span className="text-rose-600 dark:text-rose-400">
                                  &middot; {table.orphanCount} orphan(s)
                                </span>
                              )}
                            </p>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                              {table.foreignKeys.map((fk, idx) => (
                                <div
                                  key={idx}
                                  className="p-2.5 rounded-lg border border-slate-200 dark:border-slate-700/70 bg-slate-50/60 dark:bg-slate-800/30 space-y-1"
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="font-mono font-bold text-slate-800 dark:text-slate-100 truncate">
                                      {fk.from} &rarr; {fk.refTable}({fk.refColumn})
                                    </span>
                                    <SeverityBadge status={fk.status} />
                                  </div>
                                  <p className="text-slate-600 dark:text-slate-400">
                                    ON DELETE: {fk.onDelete}
                                  </p>
                                  {fk.message && (
                                    <p className="text-amber-700 dark:text-amber-300 font-semibold">{fk.message}</p>
                                  )}
                                </div>
                              ))}
                            </div>
                          </div>
                        )}

                        {table.indexes.length > 0 && (
                          <div className="space-y-1.5">
                            <p className="font-black text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                              <ListTree className="w-3.5 h-3.5" /> Indexes ({table.indexes.length})
                            </p>
                            <div className="space-y-1.5">
                              {table.indexes.map((ix) => (
                                <div
                                  key={ix.name}
                                  className="p-2.5 rounded-lg border border-slate-200 dark:border-slate-700/70 bg-slate-50/60 dark:bg-slate-800/30 space-y-1"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <span className="font-mono font-bold text-slate-800 dark:text-slate-100 break-all">
                                      {ix.name}
                                      {ix.expectedUnique ? ' (UNIQUE)' : ''}
                                    </span>
                                    <SeverityBadge status={ix.status} />
                                  </div>
                                  <p className="text-slate-600 dark:text-slate-400 font-mono">
                                    Expected: ({ix.expectedColumns.join(', ')})
                                    {ix.actualColumns.length > 0 ? ` · Actual: (${ix.actualColumns.join(', ')})` : ''}
                                  </p>
                                  {ix.message && (
                                    <p className={ix.status === 'error' ? 'text-rose-700 dark:text-rose-300 font-semibold' : 'text-amber-700 dark:text-amber-300 font-semibold'}>
                                      {ix.message}
                                    </p>
                                  )}
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </section>
  );
}
