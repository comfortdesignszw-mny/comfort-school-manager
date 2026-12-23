import { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession, getSettings } from '../db';
import {
  Banknote,
  CheckCircle,
  XCircle,
  Clock,
  ShieldCheck,
  AlertTriangle,
  WifiOff,
  FileImage,
  RotateCcw,
} from 'lucide-react';
import type { FeeTransaction, PaymentProof, UserRole } from '../types';
import { apiFetch, canCallCloudApi } from '../services/apiClient';
import { getR2FileUrl } from '../services/r2FileService';
import { pullCloudTruth } from '../services/cloudSyncService';
import { getSyncStatus, subscribeSyncStatus, syncPendingQueue, type SyncStatusState } from '../services/syncService';

const ALLOWED_FEE_VERIFIER_ROLES = new Set<UserRole>(['PlatformOwner', 'TenantAdmin', 'HeadTeacher', 'Bursar']);

export default function FeeVerification() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const canVerifyFees = !!session && ALLOWED_FEE_VERIFIER_ROLES.has(session.role);
  const settings = getSettings(activeSchoolId);
  const [syncStatus, setSyncStatus] = useState<SyncStatusState>(() => getSyncStatus());

  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [rejectTarget, setRejectTarget] = useState<{ id: string; label: string } | null>(null);
  const [reverseTarget, setReverseTarget] = useState<{ id: string; label: string } | null>(null);
  const [actionReason, setActionReason] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  useEffect(() => {
    return subscribeSyncStatus(setSyncStatus);
  }, []);

  const isOfflineBlocked =
    syncStatus.state === 'offline' || !!syncStatus.noBackend || !canCallCloudApi();

  const proofs =
    useLiveQuery(async () => {
      if (!canVerifyFees) return [];
      const all = await db.paymentProofs.reverse().toArray();
      return all.filter((p) => (p.schoolId || 'comfort-academy') === activeSchoolId);
    }, [activeSchoolId, canVerifyFees]) || [];

  const allFees =
    useLiveQuery(async () => {
      if (!canVerifyFees) return [];
      const all = await db.fees.reverse().toArray();
      return all.filter((f) => (f.schoolId || 'comfort-academy') === activeSchoolId);
    }, [activeSchoolId, canVerifyFees]) || [];

  const unverifiedEcoBankFees = useMemo(
    () =>
      allFees.filter(
        (f) =>
          f.reversalStatus !== 'Reversed' &&
          (f.paymentMethod === 'EcoCash' ||
            f.paymentMethod === 'BankTransfer' ||
            f.approvalStatus === 'Pending' ||
            f.verificationStatus === 'Unverified')
      ),
    [allFees]
  );

  // Compute duplicate-reference and duplicate student+amount+date warnings client-side as well as displaying server warnings
  const duplicateProofIds = useMemo(() => {
    const warnings = new Map<number, string>();
    const refCounts = new Map<string, number>();
    const comboCounts = new Map<string, number>();
    proofs.forEach((p) => {
      if (p.status === 'Rejected') return;
      const ref = (p.reference || '').trim().toLowerCase();
      if (ref) refCounts.set(ref, (refCounts.get(ref) || 0) + 1);
      const d = (p.date || '').slice(0, 10);
      const combo = `${p.studentId}:${Number(p.amount).toFixed(2)}:${d}`;
      comboCounts.set(combo, (comboCounts.get(combo) || 0) + 1);
    });
    proofs.forEach((p) => {
      if (!p.id) return;
      if (p.duplicateWarning) {
        warnings.set(p.id, p.duplicateWarning);
        return;
      }
      const ref = (p.reference || '').trim().toLowerCase();
      const d = (p.date || '').slice(0, 10);
      const combo = `${p.studentId}:${Number(p.amount).toFixed(2)}:${d}`;
      if (ref && (refCounts.get(ref) || 0) > 1) {
        warnings.set(p.id, `Duplicate reference "${p.reference}"`);
      } else if ((comboCounts.get(combo) || 0) > 1) {
        warnings.set(p.id, 'Possible duplicate: same student, amount & date');
      }
    });
    return warnings;
  }, [proofs]);

  if (!canVerifyFees) {
    return (
      <div className="max-w-xl mx-auto p-8 rounded-2xl border border-red-200 dark:border-red-900/40 bg-red-50 dark:bg-red-950/30 text-center space-y-3">
        <ShieldCheck className="w-12 h-12 mx-auto text-red-600 dark:text-red-400" />
        <h2 className="text-xl font-black text-gray-900 dark:text-white">Bursar or Administrator Access Required</h2>
        <p className="text-sm text-gray-600 dark:text-gray-300">
          Only authorized Bursars, Head Teachers, and School Administrators can approve or verify fee payments.
        </p>
      </div>
    );
  }

  const runOnlinePaymentAction = async (
    recordId: string,
    action: 'approve' | 'verify' | 'reject' | 'reverse',
    reason?: string,
    alsoCreateFeeFromProof?: PaymentProof
  ) => {
    if (isOfflineBlocked) {
      setFeedback({ type: 'error', text: 'Needs internet: Payment approvals, verifications, and reversals only run online.' });
      return;
    }

    setFeedback(null);
    setBusyId(recordId);
    try {
      // Flush pending captures first so newly captured offline payments exist on D1 before approval
      await syncPendingQueue();

      const res = await apiFetch<{
        ok: boolean;
        officialReceiptNumber?: string;
        version?: number;
        payload?: Record<string, unknown>;
        error?: string;
      }>(`/api/payments/${encodeURIComponent(recordId)}/${action}`, {
        method: 'POST',
        body: { schoolId: activeSchoolId, reason },
      });

      if (!res.ok) {
        setFeedback({
          type: 'error',
          text: res.offline
            ? 'Needs internet: Could not complete online approval while disconnected.'
            : res.error || `Failed to ${action} payment.`,
        });
        return;
      }

      if (alsoCreateFeeFromProof && (action === 'approve' || action === 'verify')) {
        const officialReceipt = res.data?.officialReceiptNumber || `REC-${new Date().getFullYear()}-${recordId.slice(-4)}`;
        const alreadyHasFee = allFees.some(
          (f) =>
            (f.referenceCode && alsoCreateFeeFromProof.reference && f.referenceCode === alsoCreateFeeFromProof.reference) ||
            f.receiptNumber === officialReceipt
        );
        if (!alreadyHasFee) {
          await db.fees.add({
            schoolId: alsoCreateFeeFromProof.schoolId || activeSchoolId,
            studentId: alsoCreateFeeFromProof.studentId,
            studentName: alsoCreateFeeFromProof.studentName,
            termOrMonth: 'Term Current',
            amount: alsoCreateFeeFromProof.amount,
            receiptNumber: officialReceipt,
            officialReceiptNumber: officialReceipt,
            paymentMethod: alsoCreateFeeFromProof.method,
            referenceCode: alsoCreateFeeFromProof.reference,
            approvalStatus: 'Approved',
            verificationStatus: 'Verified',
            approvedBy: session?.fullName,
            approvedAt: new Date().toISOString(),
            verifiedBy: session?.fullName,
            verifiedAt: new Date().toISOString(),
            date: new Date().toISOString(),
            status: 'Paid',
            syncStatus: 'Synced',
          });
          await syncPendingQueue();
        }
      }

      await pullCloudTruth({ schoolId: activeSchoolId, forceFull: false });
      setFeedback({
        type: 'success',
        text:
          action === 'approve' || action === 'verify'
            ? `Payment ${action === 'verify' ? 'verified' : 'approved'} on server! Official receipt: ${res.data?.officialReceiptNumber || 'Issued'}`
            : action === 'reject'
              ? 'Payment rejected and recorded in server audit log.'
              : 'Payment reversed on server and audited.',
      });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <span className="bg-primary/10 text-primary text-xs px-2.5 py-1 rounded-full font-bold uppercase tracking-wider">Bursar Workspace</span>
          <h1 className="text-2xl font-black text-gray-900 dark:text-white mt-2">Payment Verification &amp; Approval Queue</h1>
          <p className="text-sm text-gray-500 mt-1">
            Online-only Bursar approval. EcoCash &amp; Bank Transfers remain Unverified until manually checked against statements.
          </p>
        </div>
        {isOfflineBlocked && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-100 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 text-xs font-extrabold shrink-0">
            <WifiOff className="w-3.5 h-3.5" />
            Approvals Need internet
          </span>
        )}
      </div>

      {feedback && (
        <div
          className={`px-4 py-3 rounded-xl text-sm font-semibold border ${
            feedback.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/40 text-emerald-700 dark:text-emerald-300'
              : 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800/40 text-rose-700 dark:text-rose-300'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* Parent Proof Submissions Queue */}
      <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-xs">
        <div className="px-5 py-4 border-b border-gray-200 dark:border-slate-800 bg-gray-50/70 dark:bg-slate-950/40">
          <h2 className="font-black text-base text-gray-900 dark:text-white">
            Submitted EcoCash &amp; Bank Proof Slips ({proofs.length})
          </h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[780px]">
            <thead>
              <tr className="bg-slate-50 dark:bg-slate-950 text-[11px] font-bold uppercase text-slate-500 border-b border-slate-200 dark:border-slate-800">
                <th className="py-3 px-4">Student</th>
                <th className="py-3 px-4">Method</th>
                <th className="py-3 px-4">Amount ({settings.currency})</th>
                <th className="py-3 px-4">Reference &amp; Warnings</th>
                <th className="py-3 px-4">Slip</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Online Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-slate-800 text-sm">
              {proofs.length > 0 ? (
                proofs.map((p) => {
                  const dupMsg = p.id ? duplicateProofIds.get(p.id) : p.duplicateWarning;
                  const slipUrl = p.slipR2Key ? getR2FileUrl(p.slipR2Key) : p.proofUrl || '';
                  const isDone = p.status === 'Verified' || p.status === 'Approved' || p.status === 'Rejected';
                  return (
                    <tr key={p.id}>
                      <td className="py-3 px-4">
                        <div className="font-bold text-gray-900 dark:text-white">{p.studentName}</div>
                        <div className="text-xs text-gray-500">By: {p.submittedBy}</div>
                      </td>
                      <td className="py-3 px-4">
                        <span className="font-semibold text-primary">{p.method}</span>
                      </td>
                      <td className="py-3 px-4 font-black">
                        {settings.currency} {p.amount.toFixed(2)}
                      </td>
                      <td className="py-3 px-4 space-y-1">
                        <code className="bg-gray-100 dark:bg-slate-800 px-2 py-1 rounded font-mono text-xs">{p.reference}</code>
                        {dupMsg && (
                          <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 text-[11px] font-bold">
                            <AlertTriangle className="w-3 h-3 shrink-0" />
                            <span>{dupMsg}</span>
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        {slipUrl ? (
                          <button
                            type="button"
                            onClick={() => setPreviewUrl(slipUrl)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-bold hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                          >
                            <FileImage className="w-3.5 h-3.5 text-primary" />
                            View Slip
                          </button>
                        ) : p.slipPendingFileId ? (
                          <span className="text-xs text-amber-600 font-semibold">Queued upload</span>
                        ) : (
                          <span className="text-xs text-slate-400">No file</span>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <span
                          className={`px-2.5 py-1 rounded-full text-xs font-bold inline-flex items-center gap-1 ${
                            p.status === 'Verified' || p.status === 'Approved'
                              ? 'bg-emerald-100 text-emerald-800'
                              : p.status === 'Rejected'
                                ? 'bg-rose-100 text-rose-800'
                                : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {(p.status === 'Verified' || p.status === 'Approved') && <CheckCircle className="w-3.5 h-3.5" />}
                          {p.status === 'Pending' && <Clock className="w-3.5 h-3.5" />}
                          {p.status === 'Rejected' && <XCircle className="w-3.5 h-3.5" />}
                          {p.status}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right">
                        {!isDone && p.id && (
                          <div className="flex justify-end gap-2">
                            <button
                              type="button"
                              disabled={isOfflineBlocked || busyId === String(p.id)}
                              onClick={() => void runOnlinePaymentAction(String(p.id), 'approve', undefined, p)}
                              className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg text-xs font-bold transition-colors cursor-pointer"
                            >
                              {isOfflineBlocked ? 'Needs internet' : busyId === String(p.id) ? 'Verifying...' : 'Verify & Issue Receipt'}
                            </button>
                            <button
                              type="button"
                              disabled={isOfflineBlocked || busyId === String(p.id)}
                              onClick={() => {
                                setRejectTarget({ id: String(p.id), label: `${p.studentName} (${p.reference})` });
                                setActionReason('');
                              }}
                              className="px-3 py-1.5 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-lg text-xs font-bold transition-colors cursor-pointer"
                            >
                              {isOfflineBlocked ? 'Needs internet' : 'Reject'}
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-gray-400">
                    <Banknote className="w-10 h-10 mx-auto mb-2 opacity-50" />
                    No submitted parent proof slips yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* EcoCash / Bank Transfer & Pending Ledger Entries Needing Manual Verification */}
      <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-800 rounded-2xl overflow-hidden shadow-xs">
        <div className="px-5 py-4 border-b border-gray-200 dark:border-slate-800 bg-gray-50/70 dark:bg-slate-950/40">
          <h2 className="font-black text-base text-gray-900 dark:text-white">
            EcoCash, Bank Transfers &amp; Pending Ledger Verifications ({unverifiedEcoBankFees.length})
          </h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[760px]">
            <thead>
              <tr className="bg-slate-50 dark:bg-slate-950 text-[11px] font-bold uppercase text-slate-500 border-b border-slate-200 dark:border-slate-800">
                <th className="py-3 px-4">Student &amp; Date</th>
                <th className="py-3 px-4">Method &amp; Receipt</th>
                <th className="py-3 px-4">Amount</th>
                <th className="py-3 px-4">Approval / Verification</th>
                <th className="py-3 px-4 text-right">Bursar Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-slate-800 text-sm">
              {unverifiedEcoBankFees.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-gray-400">
                    All EcoCash, bank transfer, and ledger payments have been checked.
                  </td>
                </tr>
              ) : (
                unverifiedEcoBankFees.map((f: FeeTransaction) => (
                  <tr key={f.id}>
                    <td className="py-3 px-4">
                      <div className="font-bold text-gray-900 dark:text-white">{f.studentName}</div>
                      <div className="text-xs text-gray-500">{new Date(f.date).toLocaleDateString()} &bull; {f.termOrMonth}</div>
                    </td>
                    <td className="py-3 px-4 space-y-1">
                      <div className="text-xs font-bold text-primary">{f.paymentMethod || 'Cash'}</div>
                      <code className="text-xs font-mono bg-slate-100 dark:bg-slate-800 px-2 py-0.5 rounded">
                        {f.receiptNumber || `PENDING-${f.id}`}
                      </code>
                      {f.referenceCode && <div className="text-[11px] text-slate-500">Ref: {f.referenceCode}</div>}
                      {f.duplicateWarning && (
                        <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-100 text-amber-800 text-[11px] font-bold">
                          <AlertTriangle className="w-3 h-3" /> {f.duplicateWarning}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 font-black">
                      {settings.currency} {Number(f.amount || 0).toFixed(2)}
                    </td>
                    <td className="py-3 px-4 text-xs space-y-1">
                      <div>
                        Approval: <strong>{f.approvalStatus || 'Pending'}</strong>
                      </div>
                      <div>
                        Bank/EcoCash Check:{' '}
                        <strong className={f.verificationStatus === 'Verified' ? 'text-emerald-600' : 'text-amber-600'}>
                          {f.verificationStatus || 'Unverified'}
                        </strong>
                      </div>
                    </td>
                    <td className="py-3 px-4 text-right">
                      <div className="flex justify-end gap-1.5 flex-wrap">
                        {f.id && f.approvalStatus !== 'Approved' && (
                          <button
                            type="button"
                            disabled={isOfflineBlocked || busyId === String(f.id)}
                            onClick={() => void runOnlinePaymentAction(String(f.id), 'approve')}
                            className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
                          >
                            {isOfflineBlocked ? 'Needs internet' : 'Approve'}
                          </button>
                        )}
                        {f.id && f.verificationStatus !== 'Verified' && (
                          <button
                            type="button"
                            disabled={isOfflineBlocked || busyId === String(f.id)}
                            onClick={() => void runOnlinePaymentAction(String(f.id), 'verify')}
                            className="px-2.5 py-1.5 rounded-lg bg-primary hover:opacity-95 disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
                          >
                            {isOfflineBlocked ? 'Needs internet' : 'Verify Manual Check'}
                          </button>
                        )}
                        {f.id && (
                          <button
                            type="button"
                            disabled={isOfflineBlocked || busyId === String(f.id)}
                            onClick={() => {
                              setReverseTarget({ id: String(f.id), label: `${f.studentName} (${settings.currency} ${f.amount.toFixed(2)})` });
                              setActionReason('');
                            }}
                            className="px-2.5 py-1.5 rounded-lg border border-rose-300 text-rose-700 hover:bg-rose-600 hover:text-white disabled:opacity-50 text-xs font-bold inline-flex items-center gap-1 cursor-pointer"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>{isOfflineBlocked ? 'Needs internet' : 'Reverse'}</span>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Reject Reason Modal */}
      {rejectTarget && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-xs z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-2xl p-6 max-w-md w-full space-y-4 shadow-xl">
            <h3 className="text-lg font-bold text-gray-900 dark:text-white">Reject Payment: {rejectTarget.label}</h3>
            <p className="text-sm text-gray-500 dark:text-gray-400">Enter a clear rejection reason (required by server audit log):</p>
            <textarea
              value={actionReason}
              onChange={(e) => setActionReason(e.target.value)}
              rows={3}
              placeholder="e.g., Reference code not found in EcoCash/bank statement"
              className="w-full rounded-xl border border-gray-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-primary"
            />
            <div className="flex justify-end gap-2">
              <button
                onClick={() => {
                  setRejectTarget(null);
                  setActionReason('');
                }}
                className="px-4 py-2 rounded-lg text-sm font-semibold text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  const target = rejectTarget;
                  setRejectTarget(null);
                  void runOnlinePaymentAction(target.id, 'reject', actionReason.trim());
                }}
                disabled={isOfflineBlocked || actionReason.trim().length < 3}
                className="px-4 py-2 rounded-lg text-sm font-bold bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white cursor-pointer"
              >
                {isOfflineBlocked ? 'Needs internet' : 'Confirm Reject'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Reverse Reason Modal */}
      {reverseTarget && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-xs z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-rose-300 dark:border-rose-700 rounded-2xl p-6 max-w-md w-full space-y-4 shadow-xl">
            <h3 className="text-lg font-bold text-gray-900 dark:text-white">Reverse Payment: {reverseTarget.label}</h3>
            <p className="text-sm text-gray-500 dark:text-gray-400">Payments are append-only. Enter a clear reversal reason:</p>
            <textarea
              value={actionReason}
              onChange={(e) => setActionReason(e.target.value)}
              rows={3}
              placeholder="e.g., Duplicate payment entry or bounced transfer"
              className="w-full rounded-xl border border-gray-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-primary"
            />
            <div className="flex justify-end gap-2">
              <button
                onClick={() => {
                  setReverseTarget(null);
                  setActionReason('');
                }}
                className="px-4 py-2 rounded-lg text-sm font-semibold text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  const target = reverseTarget;
                  setReverseTarget(null);
                  void runOnlinePaymentAction(target.id, 'reverse', actionReason.trim());
                }}
                disabled={isOfflineBlocked || actionReason.trim().length < 3}
                className="px-4 py-2 rounded-lg text-sm font-bold bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white cursor-pointer"
              >
                {isOfflineBlocked ? 'Needs internet' : 'Reverse Online'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Payment Proof Image/File Preview */}
      {previewUrl && (
        <div className="fixed inset-0 bg-black/70 z-[90] flex items-center justify-center p-4" onClick={() => setPreviewUrl(null)}>
          <div className="bg-white dark:bg-slate-900 rounded-2xl p-4 max-w-2xl w-full space-y-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex justify-between items-center">
              <h3 className="font-bold text-gray-900 dark:text-white">Payment Proof Attachment</h3>
              <button onClick={() => setPreviewUrl(null)} className="px-3 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-bold cursor-pointer">
                Close
              </button>
            </div>
            <img src={previewUrl} alt="Payment proof" className="max-h-[70vh] mx-auto rounded-xl object-contain" />
          </div>
        </div>
      )}
    </div>
  );
}
