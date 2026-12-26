import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ShieldCheck,
  FileSearch,
  ClipboardCheck,
  Lock,
  ListChecks,
  RefreshCw,
  CheckCircle2,
  Circle,
  Plus,
  Trash2,
  Building2,
  AlertCircle,
  WifiOff,
  Search,
} from 'lucide-react';
import { db, getCurrentSession } from '../db';
import type { CdpaChecklistItem, ConsentRecord, RetentionRule } from '../types';
import { apiFetch, canCallCloudApi } from '../services/apiClient';
import { getSyncStatus, subscribeSyncStatus, type SyncStatusState } from '../services/syncService';
import { saveSyncedLocalRecord } from '../services/localRecordSyncService';
import OnboardingChecklist from '../components/OnboardingChecklist';
import type { ViewType } from '../components/Sidebar';

type GovernanceTab = 'audit' | 'cdpa' | 'consent' | 'onboarding';

interface AuditLogRow {
  id: string;
  schoolId?: string;
  actorId?: string;
  actorName?: string;
  action: string;
  entityType?: string;
  entityId?: string;
  details?: string;
  createdAt: string;
  source: 'cloud' | 'local';
}

const DEFAULT_CDPA_ITEMS: CdpaChecklistItem[] = [
  {
    id: 'cdpa-dpo',
    label: 'Appoint a Data Protection Officer (DPO) and notify POTRAZ',
    category: 'DPO & Licensing',
    reference: 'SI 155 of 2024',
    completed: false,
  },
  {
    id: 'cdpa-license',
    label: 'Register school as a licensed Data Controller (where applicable)',
    category: 'DPO & Licensing',
    reference: 'SI 155 of 2024',
    completed: false,
  },
  {
    id: 'cdpa-ropa',
    label: 'Maintain a Record of Processing Activities (RoPA)',
    category: 'DPO & Licensing',
    reference: 'CDPA [Ch 12:07]',
    completed: false,
  },
  {
    id: 'cdpa-consent',
    label: 'Collect verifiable guardian consent for child photos, media, and external sharing',
    category: 'Consent & Rights',
    reference: 'CDPA Child Data',
    completed: false,
  },
  {
    id: 'cdpa-privacy-notice',
    label: 'Share clear Privacy Policy & Terms with parents, learners, and staff',
    category: 'Consent & Rights',
    reference: 'CDPA Transparency',
    completed: false,
  },
  {
    id: 'cdpa-staff-confidentiality',
    label: 'Record staff confidentiality undertakings and least-privilege role assignments',
    category: 'Security & Breach',
    reference: 'CDPA Security',
    completed: false,
  },
  {
    id: 'cdpa-breach-plan',
    label: 'Document a 24–72 hour incident & breach response reporting procedure',
    category: 'Security & Breach',
    reference: 'CDPA Breach Notice',
    completed: false,
  },
  {
    id: 'cdpa-retention',
    label: 'Enforce retention & safe disposal periods for academic and financial records',
    category: 'Retention & Transfers',
    reference: 'CDPA Storage Limit',
    completed: false,
  },
  {
    id: 'cdpa-cross-border',
    label: 'Document safeguards for any cloud hosting or third-party data transfers',
    category: 'Retention & Transfers',
    reference: 'CDPA Section 28',
    completed: false,
  },
];

const DEFAULT_RETENTION_RULES: RetentionRule[] = [
  {
    id: 'ret-finance',
    recordCategory: 'Fee receipts, ledgers & verified payment proofs',
    retentionYears: 7,
    legalBasis: 'Statutory audit & tax compliance',
    disposalMethod: 'Archive then Purge',
  },
  {
    id: 'ret-academic',
    recordCategory: 'Learner enrolment history & term results',
    retentionYears: 10,
    legalBasis: 'Ministry of Education record guidelines',
    disposalMethod: 'Archive then Purge',
  },
  {
    id: 'ret-attendance',
    recordCategory: 'Daily attendance registers',
    retentionYears: 5,
    legalBasis: 'School administration & safeguarding',
    disposalMethod: 'Secure Delete',
  },
  {
    id: 'ret-media',
    recordCategory: 'Learner photos & event consent forms',
    retentionYears: 2,
    legalBasis: 'Guardian consent duration (CDPA)',
    disposalMethod: 'Secure Delete',
  },
];

interface GovernanceProps {
  onNavigate?: (view: ViewType) => void;
}

export default function Governance({ onNavigate }: GovernanceProps) {
  const session = getCurrentSession();
  const schoolId = session?.schoolId || 'comfort-academy';
  const canManage =
    session?.role === 'PlatformOwner' ||
    session?.role === 'TenantAdmin' ||
    session?.role === 'HeadTeacher';

  const [tab, setTab] = useState<GovernanceTab>('cdpa');
  const [syncStatus, setSyncStatus] = useState<SyncStatusState>(() => getSyncStatus());

  // Audit log state
  const [auditLogs, setAuditLogs] = useState<AuditLogRow[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [auditSource, setAuditSource] = useState<'cloud' | 'local' | null>(null);
  const [auditSearch, setAuditSearch] = useState('');

  // CDPA checklist state (persisted per school)
  const cdpaKey = `cdpa_checklist_${schoolId}`;
  const [cdpaItems, setCdpaItems] = useState<CdpaChecklistItem[]>(() => {
    try {
      const raw = localStorage.getItem(cdpaKey);
      if (raw) {
        const parsed = JSON.parse(raw) as CdpaChecklistItem[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // ignore storage errors
    }
    return DEFAULT_CDPA_ITEMS;
  });

  // Consent register state (persisted per school)
  const consentKey = `consent_register_${schoolId}`;
  const [consents, setConsents] = useState<ConsentRecord[]>(() => {
    try {
      const raw = localStorage.getItem(consentKey);
      return raw ? (JSON.parse(raw) as ConsentRecord[]) : [];
    } catch {
      return [];
    }
  });
  const [newLearner, setNewLearner] = useState('');
  const [newGuardian, setNewGuardian] = useState('');
  const [newPurpose, setNewPurpose] = useState<ConsentRecord['purpose']>('Photos & Media');
  const [newStatus, setNewStatus] = useState<ConsentRecord['status']>('Granted');
  const [newNotes, setNewNotes] = useState('');

  // Retention rules state (persisted per school)
  const retentionKey = `retention_rules_${schoolId}`;
  const [retentionRules, setRetentionRules] = useState<RetentionRule[]>(() => {
    try {
      const raw = localStorage.getItem(retentionKey);
      if (raw) {
        const parsed = JSON.parse(raw) as RetentionRule[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // ignore storage errors
    }
    return DEFAULT_RETENTION_RULES;
  });

  const [govSyncMsg, setGovSyncMsg] = useState<{ kind: 'saved' | 'pending' | 'error'; text: string } | null>(null);

  useEffect(() => subscribeSyncStatus(setSyncStatus), []);

  useEffect(() => {
    const onSynced = (e: Event) => {
      const detail = (e as CustomEvent<{ entity?: string; recordId?: string }>).detail;
      if (detail?.entity !== 'governanceRecords') return;
      if (detail.recordId && detail.recordId !== schoolId) return;
      try {
        const rawCdpa = localStorage.getItem(cdpaKey);
        if (rawCdpa) setCdpaItems(JSON.parse(rawCdpa) as CdpaChecklistItem[]);
        const rawConsents = localStorage.getItem(consentKey);
        if (rawConsents) setConsents(JSON.parse(rawConsents) as ConsentRecord[]);
        const rawRet = localStorage.getItem(retentionKey);
        if (rawRet) setRetentionRules(JSON.parse(rawRet) as RetentionRule[]);
      } catch {
        // ignore storage errors
      }
    };
    window.addEventListener('comfort:synced-record-updated', onSynced);
    return () => window.removeEventListener('comfort:synced-record-updated', onSynced);
  }, [schoolId, cdpaKey, consentKey, retentionKey]);

  const syncGovernanceToCloud = (
    checklist: CdpaChecklistItem[],
    nextConsents: ConsentRecord[],
    retention: RetentionRule[]
  ) => {
    void saveSyncedLocalRecord(
      'governanceRecords',
      schoolId,
      { checklist, consents: nextConsents, retention },
      schoolId
    ).then((res) => {
      if (res.status === 'saved') {
        setGovSyncMsg({ kind: 'saved', text: 'Saved to D1.' });
      } else if (res.status === 'pending') {
        setGovSyncMsg({ kind: 'pending', text: 'Pending offline sync.' });
      } else {
        setGovSyncMsg({ kind: 'error', text: res.error || 'Could not save governance record to D1.' });
      }
    });
  };

  const loadLocalAuditLogs = useCallback(async () => {
    const localRows = await db.auditLogs.toArray();
    const filtered = localRows
      .filter((r) => (r.schoolId || 'comfort-academy') === schoolId || session?.role === 'PlatformOwner')
      .sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''))
      .slice(0, 150)
      .map((r) => ({
        id: String(r.id ?? `${r.timestamp}-${r.action}`),
        schoolId: r.schoolId,
        actorId: r.actorId,
        actorName: r.actorName,
        action: r.action,
        entityType: r.entityType,
        entityId: r.entityId,
        details: r.details,
        createdAt: r.timestamp,
        source: 'local' as const,
      }));
    setAuditLogs(filtered);
    setAuditSource('local');
  }, [schoolId, session?.role]);

  const loadAuditLogs = useCallback(async () => {
    if (!canManage) return;
    setAuditLoading(true);
    setAuditError(null);
    try {
      if (canCallCloudApi() && syncStatus.state !== 'offline' && syncStatus.state !== 'no-server') {
        const res = await apiFetch<{
          logs?: Array<{
            id: string;
            schoolId?: string;
            actorId?: string;
            actorName?: string;
            action: string;
            entityType?: string;
            entityId?: string;
            details?: string;
            createdAt: string;
          }>;
        }>('/api/audit-logs?limit=150', { timeoutMs: 10000 });
        if (res.ok && Array.isArray(res.data?.logs)) {
          setAuditLogs(res.data.logs.map((l) => ({ ...l, source: 'cloud' as const })));
          setAuditSource('cloud');
          return;
        }
        if (!res.offline) {
          setAuditError(res.error || 'Could not load server audit trail.');
        }
      }
      await loadLocalAuditLogs();
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : 'Unable to load audit trail.');
      await loadLocalAuditLogs();
    } finally {
      setAuditLoading(false);
    }
  }, [canManage, loadLocalAuditLogs, syncStatus.state]);

  useEffect(() => {
    if (tab === 'audit') {
      void loadAuditLogs();
    }
  }, [tab, loadAuditLogs]);

  const saveCdpa = (next: CdpaChecklistItem[]) => {
    setCdpaItems(next);
    try {
      localStorage.setItem(cdpaKey, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
    syncGovernanceToCloud(next, consents, retentionRules);
  };

  const toggleCdpaItem = (id: string) => {
    saveCdpa(
      cdpaItems.map((item) =>
        item.id === id
          ? { ...item, completed: !item.completed, updatedAt: new Date().toISOString() }
          : item
      )
    );
  };

  const updateCdpaField = (id: string, field: 'owner' | 'notes', value: string) => {
    saveCdpa(
      cdpaItems.map((item) =>
        item.id === id ? { ...item, [field]: value, updatedAt: new Date().toISOString() } : item
      )
    );
  };

  const saveConsents = (next: ConsentRecord[]) => {
    setConsents(next);
    try {
      localStorage.setItem(consentKey, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
    syncGovernanceToCloud(cdpaItems, next, retentionRules);
  };

  const handleAddConsent = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newLearner.trim() || !newGuardian.trim()) return;
    const item: ConsentRecord = {
      id: `con-${Date.now()}`,
      schoolId,
      campusId: 'main',
      learnerName: newLearner.trim(),
      guardianName: newGuardian.trim(),
      purpose: newPurpose,
      status: newStatus,
      recordedAt: new Date().toISOString(),
      notes: newNotes.trim() || undefined,
    };
    saveConsents([item, ...consents]);
    setNewLearner('');
    setNewGuardian('');
    setNewNotes('');
  };

  const handleDeleteConsent = (id: string) => {
    saveConsents(consents.filter((c) => c.id !== id));
  };

  const handleUpdateRetentionYears = (id: string, years: number) => {
    const clamped = Math.max(1, Math.min(30, Number.isFinite(years) ? years : 1));
    const next = retentionRules.map((r) => (r.id === id ? { ...r, retentionYears: clamped } : r));
    setRetentionRules(next);
    try {
      localStorage.setItem(retentionKey, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
    syncGovernanceToCloud(cdpaItems, consents, next);
  };

  const cdpaDone = cdpaItems.filter((i) => i.completed).length;
  const cdpaPct = Math.round((cdpaDone / Math.max(1, cdpaItems.length)) * 100);

  const filteredAudit = useMemo(() => {
    const q = auditSearch.trim().toLowerCase();
    if (!q) return auditLogs;
    return auditLogs.filter(
      (l) =>
        l.action.toLowerCase().includes(q) ||
        (l.actorName || '').toLowerCase().includes(q) ||
        (l.entityType || '').toLowerCase().includes(q) ||
        (l.details || '').toLowerCase().includes(q)
    );
  }, [auditLogs, auditSearch]);

  if (!canManage) {
    return (
      <div className="max-w-2xl mx-auto glass-card p-8 text-center space-y-3">
        <ShieldCheck className="w-12 h-12 mx-auto text-rose-600" />
        <h2 className="text-2xl font-black text-[#111111] dark:text-white">
          Administrator Access Required
        </h2>
        <p className="text-base text-slate-600 dark:text-slate-400">
          Governance, audit trails, and CDPA compliance controls are restricted to School Administrators, Head Teachers, and the Platform Owner.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-[#111111] dark:text-white">
            Governance &amp; Compliance
          </h1>
          <p className="text-base text-slate-600 dark:text-slate-400 mt-1">
            Audit trail, Zimbabwe CDPA [Ch 12:07] checklist, consent register, retention rules, and branch readiness.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {govSyncMsg && (
            <span
              className={`px-3 py-1.5 rounded-xl text-xs font-extrabold ${
                govSyncMsg.kind === 'error'
                  ? 'bg-rose-50 text-rose-700 border border-rose-200 dark:bg-rose-950/30 dark:text-rose-300 dark:border-rose-800'
                  : govSyncMsg.kind === 'pending'
                    ? 'bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/30 dark:text-amber-300 dark:border-amber-800'
                    : 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/30 dark:text-emerald-300 dark:border-emerald-800'
              }`}
            >
              {govSyncMsg.text}
            </span>
          )}
          <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-sm font-bold text-slate-700 dark:text-slate-200">
            <Building2 className="w-4 h-4 text-primary" />
            <span>Active Campus: Main</span>
          </div>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
        {[
          { id: 'cdpa', label: `CDPA Checklist (${cdpaPct}%)`, icon: ClipboardCheck },
          { id: 'audit', label: 'Audit Trail', icon: FileSearch },
          { id: 'consent', label: `Consent & Retention (${consents.length})`, icon: Lock },
          { id: 'onboarding', label: 'Role Onboarding', icon: ListChecks },
        ].map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id as GovernanceTab)}
              className={`glow-interactive inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-base font-bold cursor-pointer border ${
                active
                  ? 'bg-primary text-white border-primary'
                  : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      {/* CDPA Checklist Tab */}
      {tab === 'cdpa' && (
        <div className="space-y-4">
          <div className="glass-card p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h2 className="text-xl font-black text-[#111111] dark:text-white">
                Zimbabwe CDPA &amp; SI 155 of 2024 Readiness
              </h2>
              <p className="text-base text-slate-600 dark:text-slate-400">
                {cdpaDone} of {cdpaItems.length} operational safeguards marked complete ({cdpaPct}%).
              </p>
            </div>
            <div className="w-full sm:w-52 h-3 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden shrink-0">
              <div
                className="h-full bg-emerald-500 transition-all duration-300"
                style={{ width: `${cdpaPct}%` }}
              />
            </div>
          </div>

          <div className="space-y-3">
            {cdpaItems.map((item) => (
              <div
                key={item.id}
                className={`glass-card p-4 sm:p-5 space-y-3 ${
                  item.completed ? 'border-emerald-300 dark:border-emerald-700/50' : ''
                }`}
              >
                <div className="flex items-start gap-3">
                  <button
                    type="button"
                    onClick={() => toggleCdpaItem(item.id)}
                    aria-label={item.completed ? 'Mark incomplete' : 'Mark complete'}
                    className="mt-0.5 cursor-pointer text-emerald-600 dark:text-emerald-400 shrink-0"
                  >
                    {item.completed ? (
                      <CheckCircle2 className="w-6 h-6" />
                    ) : (
                      <Circle className="w-6 h-6 text-slate-400 dark:text-slate-600" />
                    )}
                  </button>
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 mb-1">
                      <span className="px-2 py-0.5 rounded bg-blue-50 dark:bg-blue-500/20 text-primary dark:text-blue-300 text-xs font-extrabold">
                        {item.category}
                      </span>
                      <span className="text-xs font-mono font-bold text-slate-500 dark:text-slate-400">
                        {item.reference}
                      </span>
                    </div>
                    <p
                      className={`text-base font-bold ${
                        item.completed
                          ? 'text-slate-500 dark:text-slate-400 line-through'
                          : 'text-[#111111] dark:text-white'
                      }`}
                    >
                      {item.label}
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pl-9">
                  <input
                    type="text"
                    value={item.owner || ''}
                    onChange={(e) => updateCdpaField(item.id, 'owner', e.target.value)}
                    placeholder="Responsible person (e.g., DPO / Head Teacher)"
                    className="input-field py-2 text-sm sm:text-base"
                  />
                  <input
                    type="text"
                    value={item.notes || ''}
                    onChange={(e) => updateCdpaField(item.id, 'notes', e.target.value)}
                    placeholder="Evidence link or status note"
                    className="input-field py-2 text-sm sm:text-base"
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Audit Trail Tab */}
      {tab === 'audit' && (
        <div className="space-y-4">
          <div className="glass-card p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="relative flex-1 max-w-md">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={auditSearch}
                onChange={(e) => setAuditSearch(e.target.value)}
                placeholder="Search action, actor, or record..."
                className="input-field pl-9 py-2 text-base"
              />
            </div>
            <div className="flex items-center gap-2">
              {auditSource && (
                <span
                  className={`px-2.5 py-1 rounded-lg text-xs font-extrabold ${
                    auditSource === 'cloud'
                      ? 'bg-emerald-50 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                      : 'bg-amber-50 dark:bg-amber-500/20 text-amber-800 dark:text-amber-300'
                  }`}
                >
                  {auditSource === 'cloud' ? 'Cloud D1 Log' : 'Local Device Log'}
                </span>
              )}
              <button
                type="button"
                disabled={auditLoading}
                onClick={() => void loadAuditLogs()}
                className="glow-interactive inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm font-bold cursor-pointer"
              >
                <RefreshCw className={`w-4 h-4 ${auditLoading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>
          </div>

          {(syncStatus.state === 'offline' || syncStatus.state === 'no-server') && (
            <div className="p-3.5 rounded-xl border border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-950/30 flex items-center gap-2.5 text-sm font-bold text-amber-900 dark:text-amber-200">
              <WifiOff className="w-4 h-4 shrink-0" />
              <span>Showing cached local audit events until the server connection returns.</span>
            </div>
          )}

          {auditError && (
            <div className="p-3.5 rounded-xl border border-rose-300 dark:border-rose-500/40 bg-rose-50 dark:bg-rose-950/30 flex items-center gap-2.5 text-sm font-bold text-rose-800 dark:text-rose-200">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{auditError}</span>
            </div>
          )}

          <div className="table-container">
            {auditLoading ? (
              <div className="p-10 text-center text-base font-medium text-slate-500">
                Loading audit trail...
              </div>
            ) : filteredAudit.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <FileSearch className="w-10 h-10 text-slate-400 mx-auto" />
                <p className="text-base font-bold text-slate-700 dark:text-slate-300">
                  No audit events found
                </p>
                <p className="text-sm text-slate-500">
                  Try clearing your search filter or refresh once online.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead className="table-header text-sm">
                    <tr>
                      <th className="p-3.5">Time</th>
                      <th className="p-3.5">Action</th>
                      <th className="p-3.5">Actor</th>
                      <th className="p-3.5">Entity</th>
                      <th className="p-3.5">Details</th>
                    </tr>
                  </thead>
                  <tbody className="text-sm sm:text-base">
                    {filteredAudit.map((row) => (
                      <tr key={row.id} className="table-row">
                        <td className="p-3.5 whitespace-nowrap font-mono text-xs sm:text-sm text-slate-600 dark:text-slate-400">
                          {new Date(row.createdAt).toLocaleString()}
                        </td>
                        <td className="p-3.5 font-bold text-[#111111] dark:text-white">
                          {row.action}
                        </td>
                        <td className="p-3.5 text-slate-700 dark:text-slate-300">
                          {row.actorName || row.actorId || 'System'}
                        </td>
                        <td className="p-3.5 font-mono text-xs sm:text-sm text-slate-600 dark:text-slate-400">
                          {row.entityType || '—'}
                          {row.entityId ? `:${row.entityId}` : ''}
                        </td>
                        <td className="p-3.5 max-w-md truncate text-slate-600 dark:text-slate-300" title={row.details || ''}>
                          {row.details || '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Consent & Retention Tab */}
      {tab === 'consent' && (
        <div className="space-y-6">
          <div className="glass-card p-5 space-y-4">
            <h2 className="text-xl font-black text-[#111111] dark:text-white">
              Guardian Consent Register
            </h2>
            <form onSubmit={handleAddConsent} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <input
                type="text"
                required
                value={newLearner}
                onChange={(e) => setNewLearner(e.target.value)}
                placeholder="Learner full name"
                className="input-field"
              />
              <input
                type="text"
                required
                value={newGuardian}
                onChange={(e) => setNewGuardian(e.target.value)}
                placeholder="Parent / Guardian name"
                className="input-field"
              />
              <select
                value={newPurpose}
                onChange={(e) => setNewPurpose(e.target.value as ConsentRecord['purpose'])}
                className="input-field"
              >
                <option value="Photos & Media">Photos &amp; Media</option>
                <option value="Third-Party Sharing">Third-Party Sharing</option>
                <option value="Digital Portal">Digital Portal</option>
                <option value="Excursions">Excursions</option>
              </select>
              <select
                value={newStatus}
                onChange={(e) => setNewStatus(e.target.value as ConsentRecord['status'])}
                className="input-field"
              >
                <option value="Granted">Granted</option>
                <option value="Pending">Pending</option>
                <option value="Withdrawn">Withdrawn</option>
              </select>
              <input
                type="text"
                value={newNotes}
                onChange={(e) => setNewNotes(e.target.value)}
                placeholder="Optional note (e.g., signed paper slip date)"
                className="input-field sm:col-span-2 lg:col-span-3"
              />
              <button
                type="submit"
                className="glow-interactive inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-primary text-white font-bold text-base cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                Record Consent
              </button>
            </form>

            {consents.length === 0 ? (
              <p className="text-base text-slate-500 py-4 text-center">
                No consent records logged yet. Add verifiable guardian consents above.
              </p>
            ) : (
              <div className="space-y-2 pt-2">
                {consents.map((c) => (
                  <div
                    key={c.id}
                    className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/40"
                  >
                    <div className="min-w-0">
                      <p className="text-base font-bold text-[#111111] dark:text-white">
                        {c.learnerName}{' '}
                        <span className="font-normal text-slate-500">— Guardian: {c.guardianName}</span>
                      </p>
                      <p className="text-sm text-slate-600 dark:text-slate-400">
                        {c.purpose} · {new Date(c.recordedAt).toLocaleDateString()}
                        {c.notes ? ` · ${c.notes}` : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <span
                        className={`px-2.5 py-1 rounded-lg text-xs font-extrabold ${
                          c.status === 'Granted'
                            ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                            : c.status === 'Withdrawn'
                              ? 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300'
                              : 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                        }`}
                      >
                        {c.status}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleDeleteConsent(c.id)}
                        className="p-2 text-slate-400 hover:text-rose-600 rounded-lg cursor-pointer"
                        aria-label="Remove consent record"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="glass-card p-5 space-y-4">
            <h2 className="text-xl font-black text-[#111111] dark:text-white">
              Data Retention Schedule
            </h2>
            <div className="space-y-3">
              {retentionRules.map((rule) => (
                <div
                  key={rule.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-xl border border-slate-200 dark:border-slate-800"
                >
                  <div>
                    <p className="text-base font-bold text-[#111111] dark:text-white">
                      {rule.recordCategory}
                    </p>
                    <p className="text-sm text-slate-600 dark:text-slate-400">
                      {rule.legalBasis} · Disposal: {rule.disposalMethod}
                    </p>
                  </div>
                  <label className="flex items-center gap-2 shrink-0 text-sm font-bold text-slate-700 dark:text-slate-300">
                    <span>Years:</span>
                    <input
                      type="number"
                      min={1}
                      max={30}
                      value={rule.retentionYears}
                      onChange={(e) => handleUpdateRetentionYears(rule.id, Number(e.target.value))}
                      className="input-field w-20 py-1.5 text-center"
                    />
                  </label>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Onboarding Tab */}
      {tab === 'onboarding' && (
        <OnboardingChecklist
          schoolId={schoolId}
          userId={session?.userId || 'local'}
          role={session?.role}
          onNavigate={onNavigate}
        />
      )}
    </div>
  );
}
