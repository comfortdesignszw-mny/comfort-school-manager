import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cloud,
  CloudOff,
  FileUp,
  GitMerge,
  RefreshCw,
  RotateCcw,
  WifiOff,
  XCircle,
} from 'lucide-react';
import { db, getCurrentSession } from '../db';
import type { ConflictRecord, FileOutboxItem, SyncQueueItem } from '../types';
import {
  getSyncStatus,
  refreshConflictsFromServer,
  refreshPendingCount,
  retryAllFailedOutbox,
  retryOutboxItem,
  subscribeSyncStatus,
  syncPendingQueue,
  type SyncStatusState,
} from '../services/syncService';
import { apiFetch } from '../services/apiClient';
import { pullCloudTruth, subscribeCloudDataUpdated } from '../services/cloudSyncService';
import D1SchemaDiagnosticsPanel from '../components/D1SchemaDiagnosticsPanel';

type TabFilter = 'all' | 'Pending' | 'Failed' | 'Conflict' | 'Synced' | 'files';

export default function SyncCentre() {
  const session = getCurrentSession();
  const schoolId = session?.schoolId || 'comfort-academy';
  const isStaffAuthorised =
    !!session && !['Student', 'Parent'].includes(session.role);
  const canInspectSchema =
    !!session && ['PlatformOwner', 'TenantAdmin', 'HeadTeacher'].includes(session.role);
  const canRepairSchema =
    !!session && ['PlatformOwner', 'TenantAdmin'].includes(session.role);

  const [syncStatus, setSyncStatus] = useState<SyncStatusState>(() => getSyncStatus());
  const [queueItems, setQueueItems] = useState<SyncQueueItem[]>([]);
  const [fileItems, setFileItems] = useState<FileOutboxItem[]>([]);
  const [conflicts, setConflicts] = useState<ConflictRecord[]>([]);
  const [tab, setTab] = useState<TabFilter>('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [resolutionNotes, setResolutionNotes] = useState<Record<string, string>>({});
  const [bannerMessage, setBannerMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const isOffline = syncStatus.state === 'offline' || syncStatus.state === 'no-server';
  const isNoServer = syncStatus.state === 'no-server';

  const loadLocalOutbox = async () => {
    const [allQueue, allFiles, allConflicts] = await Promise.all([
      db.syncQueue.toArray(),
      db.fileOutbox.toArray(),
      db.conflicts.toArray(),
    ]);

    const userId = session?.userId;
    const isOwner = session?.role === 'PlatformOwner';

    const scopedQueue = allQueue
      .filter((q) => {
        if (userId && q.userId && q.userId !== userId && !isOwner) return false;
        if (!isOwner && q.schoolId && q.schoolId !== schoolId) return false;
        return true;
      })
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    const scopedFiles = allFiles
      .filter((f) => {
        if (userId && f.userId !== userId && !isOwner) return false;
        if (!isOwner && f.schoolId !== schoolId) return false;
        return true;
      })
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    const scopedConflicts = allConflicts
      .filter((c) => isOwner || c.schoolId === schoolId)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    setQueueItems(scopedQueue);
    setFileItems(scopedFiles);
    setConflicts(scopedConflicts);
  };

  useEffect(() => {
    void loadLocalOutbox();
    if (isStaffAuthorised && !isOffline) {
      void refreshConflictsFromServer(schoolId).then(loadLocalOutbox);
    }
    const unsubSync = subscribeSyncStatus((st) => {
      setSyncStatus(st);
      void loadLocalOutbox();
    });
    const unsubCloud = subscribeCloudDataUpdated(() => {
      void loadLocalOutbox();
    });
    return () => {
      unsubSync();
      unsubCloud();
    };
  }, [schoolId, session?.userId]);

  const counts = useMemo(() => {
    const pending =
      queueItems.filter((i) => !i.status || i.status === 'Pending').length +
      fileItems.filter((f) => f.status === 'Pending').length;
    const failed =
      queueItems.filter((i) => i.status === 'Failed').length +
      fileItems.filter((f) => f.status === 'Failed').length;
    const conflict =
      conflicts.filter((c) => c.status === 'Open').length +
      queueItems.filter((i) => i.status === 'Conflict' && !i.conflictId).length;
    const synced =
      queueItems.filter((i) => i.status === 'Synced').length +
      fileItems.filter((f) => f.status === 'Synced').length;
    return { pending, failed, conflict, synced };
  }, [queueItems, fileItems, conflicts]);

  const filteredQueue = useMemo(() => {
    if (tab === 'files') return [];
    if (tab === 'all') return queueItems;
    return queueItems.filter((i) => (i.status || 'Pending') === tab);
  }, [queueItems, tab]);

  const openConflicts = useMemo(
    () => conflicts.filter((c) => c.status === 'Open'),
    [conflicts]
  );

  const handleSyncNow = async () => {
    setBulkBusy(true);
    setBannerMessage(null);
    try {
      const res = await syncPendingQueue();
      if (res.offline) {
        setBannerMessage({ type: 'err', text: 'Device is offline. Queued items remain safely saved.' });
      } else if (res.lastError) {
        setBannerMessage({ type: 'err', text: res.lastError });
      } else {
        await pullCloudTruth({ schoolId, forceFull: true });
        if (isStaffAuthorised) await refreshConflictsFromServer(schoolId);
        setBannerMessage({
          type: 'ok',
          text: `Sync complete (${res.synced} uploaded${res.failed > 0 ? `, ${res.failed} need review` : ''}).`,
        });
      }
      await loadLocalOutbox();
    } finally {
      setBulkBusy(false);
    }
  };

  const handleRetryOne = async (id: string) => {
    if (isOffline) {
      setBannerMessage({ type: 'err', text: 'Needs internet to retry sync.' });
      return;
    }
    setBusyId(id);
    setBannerMessage(null);
    try {
      await retryOutboxItem(id);
      await loadLocalOutbox();
    } finally {
      setBusyId(null);
    }
  };

  const handleRetryAllFailed = async () => {
    if (isOffline) {
      setBannerMessage({ type: 'err', text: 'Needs internet to retry failed items.' });
      return;
    }
    setBulkBusy(true);
    setBannerMessage(null);
    try {
      await retryAllFailedOutbox();
      await loadLocalOutbox();
      setBannerMessage({ type: 'ok', text: 'Retried failed outbox items.' });
    } finally {
      setBulkBusy(false);
    }
  };

  const handleRetryFile = async (fileId: string) => {
    if (isOffline) {
      setBannerMessage({ type: 'err', text: 'Needs internet to upload queued file.' });
      return;
    }
    setBusyId(fileId);
    try {
      await db.fileOutbox.update(fileId, { status: 'Pending', lastError: undefined });
      await syncPendingQueue();
      await loadLocalOutbox();
    } finally {
      setBusyId(null);
    }
  };

  const handleClearSyncedHistory = async () => {
    const syncedQueueIds = queueItems.filter((q) => q.status === 'Synced').map((q) => q.id);
    const syncedFileIds = fileItems.filter((f) => f.status === 'Synced').map((f) => f.id);
    if (syncedQueueIds.length > 0) await db.syncQueue.bulkDelete(syncedQueueIds);
    if (syncedFileIds.length > 0) await db.fileOutbox.bulkDelete(syncedFileIds);
    await refreshPendingCount();
    await loadLocalOutbox();
    setBannerMessage({ type: 'ok', text: 'Cleared completed sync history.' });
  };

  const handleResolveConflict = async (
    conflict: ConflictRecord,
    resolution: 'keep_client' | 'keep_server' | 'dismissed'
  ) => {
    if (isOffline) {
      setBannerMessage({ type: 'err', text: 'Needs internet to resolve conflicts on server.' });
      return;
    }
    setBusyId(conflict.id);
    setBannerMessage(null);
    try {
      const res = await apiFetch(`/api/conflicts/${encodeURIComponent(conflict.id)}/resolve`, {
        method: 'POST',
        body: {
          resolution,
          note: (resolutionNotes[conflict.id] || '').trim() || undefined,
        },
      });
      if (!res.ok) {
        setBannerMessage({ type: 'err', text: res.error || 'Could not resolve conflict.' });
        return;
      }
      // Update any local queue item linked to this conflict
      const matchingQueue = queueItems.find((q) => q.conflictId === conflict.id);
      if (matchingQueue) {
        await db.syncQueue.update(matchingQueue.id, {
          status: 'Synced',
          lastError: undefined,
        });
      }
      await refreshConflictsFromServer(schoolId);
      await pullCloudTruth({ schoolId, forceFull: true });
      await refreshPendingCount();
      await loadLocalOutbox();
      setBannerMessage({ type: 'ok', text: `Conflict resolved (${resolution.replace('_', ' ')}).` });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-black text-[#111111] dark:text-white tracking-tight">
            Sync Centre &amp; Offline Outbox
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Track pending offline actions, compressed D1 file uploads, failed retries, and version conflicts.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {counts.failed > 0 && (
            <button
              type="button"
              disabled={bulkBusy || isOffline}
              onClick={handleRetryAllFailed}
              className="btn-secondary text-xs flex items-center gap-1.5 disabled:opacity-50"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              {isOffline ? 'Needs internet' : `Retry Failed (${counts.failed})`}
            </button>
          )}
          <button
            type="button"
            disabled={bulkBusy || syncStatus.state === 'syncing' || isOffline}
            onClick={handleSyncNow}
            className="btn-primary text-xs flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${bulkBusy || syncStatus.state === 'syncing' ? 'animate-spin' : ''}`} />
            {isOffline ? 'Needs internet' : 'Sync Now'}
          </button>
        </div>
      </div>

      {/* Connection & Last Synced Bar */}
      <div className="card p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div
            className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
              isOffline
                ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
            }`}
          >
            {isOffline ? <CloudOff className="w-5 h-5" /> : <Cloud className="w-5 h-5" />}
          </div>
          <div>
            <p className="text-sm font-extrabold text-[#111111] dark:text-white">
              {isNoServer
                ? 'No server connection (Local Device Outbox Active)'
                : isOffline
                  ? 'Offline Mode (Local Device Outbox Active)'
                  : syncStatus.state === 'syncing'
                    ? 'Syncing with Cloudflare D1...'
                    : 'Connected to Cloud D1'}
            </p>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Last synced:{' '}
              {syncStatus.lastSyncedAt
                ? new Date(syncStatus.lastSyncedAt).toLocaleString()
                : 'Not yet synced in this session'}
            </p>
          </div>
        </div>

        {counts.synced > 0 && (
          <button
            type="button"
            onClick={handleClearSyncedHistory}
            className="text-xs font-bold text-slate-600 dark:text-slate-300 hover:text-primary cursor-pointer self-start sm:self-center"
          >
            Clear {counts.synced} Synced Item(s)
          </button>
        )}
      </div>

      {bannerMessage && (
        <div
          className={`p-3.5 rounded-xl border text-xs font-bold flex items-center gap-2 ${
            bannerMessage.type === 'ok'
              ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-700/40 text-emerald-800 dark:text-emerald-300'
              : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-700/40 text-rose-800 dark:text-rose-300'
          }`}
        >
          {bannerMessage.type === 'ok' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 shrink-0" />
          )}
          <span>{bannerMessage.text}</span>
        </div>
      )}

      {/* Summary Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="card p-4">
          <div className="flex items-center justify-between text-xs font-bold text-slate-500">
            <span>Pending</span>
            <Clock className="w-4 h-4 text-blue-600" />
          </div>
          <p className="text-2xl font-black text-[#111111] dark:text-white mt-1">{counts.pending}</p>
        </div>
        <div className="card p-4">
          <div className="flex items-center justify-between text-xs font-bold text-slate-500">
            <span>Failed</span>
            <XCircle className="w-4 h-4 text-rose-600" />
          </div>
          <p className="text-2xl font-black text-rose-600 dark:text-rose-400 mt-1">{counts.failed}</p>
        </div>
        <div className="card p-4">
          <div className="flex items-center justify-between text-xs font-bold text-slate-500">
            <span>Conflicts</span>
            <GitMerge className="w-4 h-4 text-amber-600" />
          </div>
          <p className="text-2xl font-black text-amber-600 dark:text-amber-400 mt-1">{counts.conflict}</p>
        </div>
        <div className="card p-4">
          <div className="flex items-center justify-between text-xs font-bold text-slate-500">
            <span>Synced</span>
            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
          </div>
          <p className="text-2xl font-black text-emerald-600 dark:text-emerald-400 mt-1">{counts.synced}</p>
        </div>
      </div>

      {/* Conflicts Review Section (Authorised Staff) */}
      {isStaffAuthorised && openConflicts.length > 0 && (
        <div className="card p-5 space-y-4 border-amber-300 dark:border-amber-500/40 bg-amber-50/40 dark:bg-amber-950/15">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <GitMerge className="w-5 h-5 text-amber-600 dark:text-amber-400" />
              <h3 className="text-base font-black text-[#111111] dark:text-white">
                Version Conflicts Requiring Review ({openConflicts.length})
              </h3>
            </div>
            {isOffline && (
              <span className="text-xs font-bold text-amber-700 dark:text-amber-300 flex items-center gap-1">
                <WifiOff className="w-3.5 h-3.5" /> Needs internet
              </span>
            )}
          </div>

          <div className="space-y-3">
            {openConflicts.map((c) => (
              <div
                key={c.id}
                className="p-4 rounded-xl bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-700/40 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="text-xs font-black uppercase tracking-wider text-amber-700 dark:text-amber-400">
                      {c.entity} #{c.recordId}
                    </span>
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      Submitted by <strong>{c.submittedByName || c.submittedBy}</strong> &middot; Client base v
                      {c.baseVersion ?? '?'} vs Server v{c.currentVersion ?? '?'} &middot;{' '}
                      {new Date(c.createdAt).toLocaleString()}
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                  <div className="p-3 rounded-lg bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800/40 overflow-x-auto">
                    <p className="font-extrabold text-blue-900 dark:text-blue-300 mb-1">
                      Offline / Incoming Version
                    </p>
                    <pre className="text-[11px] font-mono text-slate-800 dark:text-slate-200 whitespace-pre-wrap break-all">
                      {JSON.stringify(c.incomingPayload, null, 2)}
                    </pre>
                  </div>
                  <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 overflow-x-auto">
                    <p className="font-extrabold text-slate-800 dark:text-slate-200 mb-1">
                      Current Server Version
                    </p>
                    <pre className="text-[11px] font-mono text-slate-700 dark:text-slate-300 whitespace-pre-wrap break-all">
                      {JSON.stringify(c.currentPayload, null, 2)}
                    </pre>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <input
                    type="text"
                    value={resolutionNotes[c.id] || ''}
                    onChange={(e) =>
                      setResolutionNotes((prev) => ({ ...prev, [c.id]: e.target.value }))
                    }
                    placeholder="Optional audit note for resolution..."
                    className="input-field text-xs flex-1"
                  />
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={isOffline || busyId === c.id}
                      onClick={() => handleResolveConflict(c, 'keep_client')}
                      className="px-3 py-2 rounded-lg bg-primary text-white text-xs font-bold hover:opacity-95 disabled:opacity-50 cursor-pointer"
                    >
                      {isOffline ? 'Needs internet' : 'Keep Incoming'}
                    </button>
                    <button
                      type="button"
                      disabled={isOffline || busyId === c.id}
                      onClick={() => handleResolveConflict(c, 'keep_server')}
                      className="px-3 py-2 rounded-lg bg-slate-700 text-white text-xs font-bold hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                    >
                      {isOffline ? 'Needs internet' : 'Keep Server'}
                    </button>
                    <button
                      type="button"
                      disabled={isOffline || busyId === c.id}
                      onClick={() => handleResolveConflict(c, 'dismissed')}
                      className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-300 disabled:opacity-50 cursor-pointer"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Filter Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
        {(
          [
            { id: 'all', label: `All Actions (${queueItems.length})` },
            { id: 'Pending', label: `Pending (${queueItems.filter((q) => !q.status || q.status === 'Pending').length})` },
            { id: 'Failed', label: `Failed (${queueItems.filter((q) => q.status === 'Failed').length})` },
            { id: 'Conflict', label: `Conflicts (${queueItems.filter((q) => q.status === 'Conflict').length})` },
            { id: 'Synced', label: `Synced (${queueItems.filter((q) => q.status === 'Synced').length})` },
            { id: 'files', label: `D1 File Queue (${fileItems.length})` },
          ] as Array<{ id: TabFilter; label: string }>
        ).map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-colors ${
              tab === t.id
                ? 'bg-primary text-white'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Outbox List or D1 File Queue */}
      {tab === 'files' ? (
        <div className="card overflow-hidden">
          {fileItems.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">
              No queued or uploaded files in the offline attachment outbox.
            </div>
          ) : (
            <div className="divide-y divide-slate-200 dark:divide-slate-800">
              {fileItems.map((f) => (
                <div key={f.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-start gap-3 min-w-0">
                    <FileUp className="w-5 h-5 text-primary shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <p className="text-sm font-bold text-[#111111] dark:text-white truncate">
                        {f.fileName}{' '}
                        <span className="text-xs font-normal text-slate-500">
                          ({Math.max(1, Math.round(f.sizeBytes / 1024))} KB)
                        </span>
                      </p>
                      <p className="text-xs text-slate-600 dark:text-slate-400">
                        {f.entityType} #{f.entityRecordId} &middot; Created {new Date(f.createdAt).toLocaleString()}
                      </p>
                      {f.r2Key && (
                        <p className="text-[11px] font-mono text-emerald-700 dark:text-emerald-400 truncate">
                          D1 File Ref: {f.r2Key}
                        </p>
                      )}
                      {f.lastError && (
                        <p className="text-xs font-semibold text-rose-600 dark:text-rose-400 mt-1">
                          {f.lastError}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span
                      className={`text-[11px] font-extrabold px-2.5 py-1 rounded-md ${
                        f.status === 'Synced'
                          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                          : f.status === 'Failed'
                            ? 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300'
                            : 'bg-blue-100 text-blue-800 dark:bg-blue-500/20 dark:text-blue-300'
                      }`}
                    >
                      {f.status}
                    </span>
                    {f.status !== 'Synced' && (
                      <button
                        type="button"
                        disabled={isOffline || busyId === f.id}
                        onClick={() => handleRetryFile(f.id)}
                        className="px-3 py-1.5 rounded-lg bg-primary text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
                      >
                        {isOffline ? 'Needs internet' : 'Retry'}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="card overflow-hidden">
          {filteredQueue.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-500">
              No outbox actions in this view.
            </div>
          ) : (
            <div className="divide-y divide-slate-200 dark:divide-slate-800">
              {filteredQueue.map((item) => {
                const st = item.status || 'Pending';
                return (
                  <div
                    key={item.id}
                    className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-black uppercase text-[#111111] dark:text-white">
                          {item.entity || item.type}
                        </span>
                        <span className="text-[11px] font-mono text-slate-500">
                          #{item.recordId || item.id.slice(0, 8)}
                        </span>
                        <span className="text-[11px] px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold">
                          {item.operation || 'upsert'}
                        </span>
                        {item.officialReceiptNumber && (
                          <span className="text-[11px] px-2 py-0.5 rounded bg-emerald-100 dark:bg-emerald-500/20 text-emerald-800 dark:text-emerald-300 font-bold">
                            Official Receipt: {item.officialReceiptNumber}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-600 dark:text-slate-400">
                        Device time: {new Date(item.deviceTime || item.createdAt).toLocaleString()}
                        {typeof item.baseVersion === 'number' ? ` · Base v${item.baseVersion}` : ''}
                        {item.attempts > 0 ? ` · Attempts: ${item.attempts}` : ''}
                      </p>
                      {item.duplicateWarning && (
                        <p className="text-xs font-bold text-amber-700 dark:text-amber-400">
                          Duplicate Warning: {item.duplicateWarning}
                        </p>
                      )}
                      {item.lastError && (
                        <p className="text-xs font-semibold text-rose-600 dark:text-rose-400">
                          {item.lastError}
                        </p>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <span
                        className={`text-[11px] font-extrabold px-2.5 py-1 rounded-md ${
                          st === 'Synced'
                            ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                            : st === 'Conflict'
                              ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                              : st === 'Failed'
                                ? 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300'
                                : 'bg-blue-100 text-blue-800 dark:bg-blue-500/20 dark:text-blue-300'
                        }`}
                      >
                        {st}
                      </span>
                      {(st === 'Failed' || st === 'Pending') && (
                        <button
                          type="button"
                          disabled={isOffline || busyId === item.id}
                          onClick={() => handleRetryOne(item.id)}
                          className="px-3 py-1.5 rounded-lg bg-primary text-white text-xs font-bold hover:opacity-95 disabled:opacity-50 cursor-pointer"
                        >
                          {isOffline ? 'Needs internet' : busyId === item.id ? 'Syncing...' : 'Retry'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {canInspectSchema && (
        <D1SchemaDiagnosticsPanel isOffline={isOffline} canRepair={canRepairSchema} />
      )}
    </div>
  );
}
