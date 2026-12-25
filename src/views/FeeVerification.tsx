import { useEffect, useMemo, useRef, useState } from 'react';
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
  Printer,
  Download,
  X,
  Phone,
  Mail,
  Bell,
} from 'lucide-react';
import type { FeeTransaction, PaymentProof, UserRole } from '../types';
import { apiFetch, canCallCloudApi } from '../services/apiClient';
import { getR2FileUrl } from '../services/r2FileService';
import { flushPendingCloudMutations, pullCloudTruth } from '../services/cloudSyncService';
import { getSyncStatus, subscribeSyncStatus, syncPendingQueue, type SyncStatusState } from '../services/syncService';
import { buildFeeReceiptHtml, saveHtmlAsPdfFile } from '../utils/pdf';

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
  const [receiptModal, setReceiptModal] = useState<{
    html: string;
    filename: string;
    receiptNo: string;
    studentName: string;
  } | null>(null);
  const receiptIframeRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    return subscribeSyncStatus(setSyncStatus);
  }, []);

  const isOfflineBlocked =
    syncStatus.state === 'offline' ||
    syncStatus.state === 'no-server' ||
    !!syncStatus.noBackend ||
    !canCallCloudApi();

  const schoolRecord = useLiveQuery(() => db.schools.get(activeSchoolId), [activeSchoolId]);

  const allStudents =
    useLiveQuery(async () => {
      if (!canVerifyFees) return [];
      const rows = await db.students.toArray();
      return rows.filter((s) => (s.schoolId || 'comfort-academy') === activeSchoolId);
    }, [activeSchoolId, canVerifyFees]) || [];

  const allClasses =
    useLiveQuery(async () => {
      if (!canVerifyFees) return [];
      const rows = await db.classes.toArray();
      return rows.filter((c) => (c.schoolId || 'comfort-academy') === activeSchoolId);
    }, [activeSchoolId, canVerifyFees]) || [];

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

  const currency = schoolRecord?.currency || settings.currency || 'USD';
  const standardFee = schoolRecord?.standardFeeAmount ?? settings.standardFeeAmount ?? 450;

  const receiptBranding = useMemo(
    () => ({
      name: schoolRecord?.name || settings.schoolName || 'Comfort School Manager',
      motto: schoolRecord?.motto || settings.schoolMotto || '',
      logo: schoolRecord?.logo || settings.schoolLogo || '',
      phone: schoolRecord?.phone || settings.schoolPhone || '',
      email: schoolRecord?.email || settings.schoolContact || '',
      address: schoolRecord?.address || settings.schoolAddress || '',
      themeColor: settings.themeColor || '#0056b3',
      currency,
      standardFeeAmount: standardFee,
    }),
    [schoolRecord, settings, currency, standardFee]
  );

  const studentMap = useMemo(() => {
    const m = new Map<number, (typeof allStudents)[number]>();
    allStudents.forEach((s) => {
      if (s.id !== undefined) m.set(s.id, s);
    });
    return m;
  }, [allStudents]);

  const classMap = useMemo(() => {
    const m = new Map<number, (typeof allClasses)[number]>();
    allClasses.forEach((c) => {
      if (c.id !== undefined) m.set(c.id, c);
    });
    return m;
  }, [allClasses]);

  const pendingProofCount = useMemo(
    () => proofs.filter((p) => p.status === 'Pending').length,
    [proofs]
  );

  const openReceiptForProof = (proof: PaymentProof, officialReceiptOverride?: string) => {
    const student = studentMap.get(proof.studentId);
    const cls = student?.schoolData?.classId !== undefined ? classMap.get(student.schoolData.classId) : undefined;
    const expectedAmount = cls?.feeAmount ?? standardFee;
    const matchingFee = allFees.find(
      (f) =>
        f.reversalStatus !== 'Reversed' &&
        ((officialReceiptOverride && f.receiptNumber === officialReceiptOverride) ||
          (proof.officialReceiptNumber &&
            (f.officialReceiptNumber === proof.officialReceiptNumber || f.receiptNumber === proof.officialReceiptNumber)) ||
          (proof.reference && f.referenceCode === proof.reference && f.studentId === proof.studentId))
    );
    const receiptNo =
      officialReceiptOverride ||
      proof.officialReceiptNumber ||
      matchingFee?.officialReceiptNumber ||
      matchingFee?.receiptNumber ||
      `REC-${new Date().getFullYear()}-${String(proof.id || '0').padStart(4, '0')}`;

    const html = buildFeeReceiptHtml({
      studentName: proof.studentName,
      studentCode: student?.nationalId,
      className: proof.studentClassName || cls?.name,
      branding: receiptBranding,
      transaction: {
        date: matchingFee?.date || proof.date || new Date().toISOString(),
        termOrMonth: proof.termOrMonth || matchingFee?.termOrMonth || 'Term Current',
        amount: Number(proof.amount || 0),
        expectedAmount,
        status: matchingFee?.status || (Number(proof.amount || 0) >= expectedAmount ? 'Paid' : 'Partial'),
        paymentMethod: proof.method,
        receiptNumber: receiptNo,
        officialReceiptNumber: receiptNo,
        paymentReference: proof.reference,
        verificationStatus: 'Verified',
        verifiedBy: matchingFee?.verifiedBy || proof.reviewedBy || session?.fullName || 'Bursar',
        recordedBy: proof.submittedBy,
        approvalReason: proof.approvalReason || (proof.submittedBy ? `Paid via parent: ${proof.submittedBy}` : undefined),
      },
    });
    const safeName = proof.studentName.replace(/[^a-zA-Z0-9_-]+/g, '_');
    setReceiptModal({
      html,
      filename: `${safeName}_${receiptNo}.pdf`,
      receiptNo,
      studentName: proof.studentName,
    });
  };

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

      let issuedReceiptNo = res.data?.officialReceiptNumber || '';
      if (alsoCreateFeeFromProof && (action === 'approve' || action === 'verify')) {
        const officialReceipt =
          issuedReceiptNo || `REC-${new Date().getFullYear()}-${recordId.slice(-4).toUpperCase()}`;
        issuedReceiptNo = officialReceipt;
        const targetStudent = studentMap.get(alsoCreateFeeFromProof.studentId);
        const targetClass =
          targetStudent?.schoolData?.classId !== undefined
            ? classMap.get(targetStudent.schoolData.classId)
            : undefined;
        const expectedAmount = targetClass?.feeAmount ?? standardFee;
        const existingPaidForStudent = allFees
          .filter(
            (f) =>
              f.studentId === alsoCreateFeeFromProof.studentId &&
              f.reversalStatus !== 'Reversed' &&
              (f.status === 'Paid' || f.status === 'Partial')
          )
          .reduce((sum, f) => sum + Number(f.amount || 0), 0);
        const feeStatus: FeeTransaction['status'] =
          expectedAmount <= 0 || existingPaidForStudent + Number(alsoCreateFeeFromProof.amount || 0) >= expectedAmount
            ? 'Paid'
            : 'Partial';
        const nowIso = new Date().toISOString();

        const existingFee = allFees.find(
          (f) =>
            (f.referenceCode &&
              alsoCreateFeeFromProof.reference &&
              f.referenceCode === alsoCreateFeeFromProof.reference &&
              f.studentId === alsoCreateFeeFromProof.studentId) ||
            f.receiptNumber === officialReceipt
        );
        if (existingFee?.id) {
          await db.fees.update(existingFee.id, {
            receiptNumber: officialReceipt,
            officialReceiptNumber: officialReceipt,
            approvalStatus: 'Approved',
            verificationStatus: 'Verified',
            approvedBy: session?.fullName,
            approvedAt: nowIso,
            verifiedBy: session?.fullName,
            verifiedAt: nowIso,
            status: feeStatus,
            updatedAt: nowIso,
            syncStatus: 'Pending',
          });
        } else {
          await db.fees.add({
            schoolId: alsoCreateFeeFromProof.schoolId || activeSchoolId,
            studentId: alsoCreateFeeFromProof.studentId,
            studentName: alsoCreateFeeFromProof.studentName,
            termOrMonth: alsoCreateFeeFromProof.termOrMonth || 'Term Current',
            amount: alsoCreateFeeFromProof.amount,
            expectedAmount,
            receiptNumber: officialReceipt,
            officialReceiptNumber: officialReceipt,
            paymentMethod: alsoCreateFeeFromProof.method,
            referenceCode: alsoCreateFeeFromProof.reference,
            approvalStatus: 'Approved',
            verificationStatus: 'Verified',
            approvedBy: session?.fullName,
            approvedAt: nowIso,
            verifiedBy: session?.fullName,
            verifiedAt: nowIso,
            date: nowIso,
            status: feeStatus,
            syncStatus: 'Pending',
            updatedAt: nowIso,
          });
        }

        if (alsoCreateFeeFromProof.id) {
          await db.paymentProofs.update(alsoCreateFeeFromProof.id, {
            status: 'Approved',
            officialReceiptNumber: officialReceipt,
            reviewedBy: session?.fullName,
            reviewedAt: nowIso,
            updatedAt: nowIso,
          });
        }
        await syncPendingQueue();
        await flushPendingCloudMutations();
      }

      await pullCloudTruth({ schoolId: activeSchoolId, forceFull: false });
      setFeedback({
        type: 'success',
        text:
          action === 'approve' || action === 'verify'
            ? `Payment ${action === 'verify' ? 'verified' : 'approved'} on server! Official receipt: ${issuedReceiptNo || 'Issued'}. Ledger updated.`
            : action === 'reject'
              ? 'Payment rejected and recorded in server audit log.'
              : 'Payment reversed on server and audited.',
      });

      if (alsoCreateFeeFromProof && (action === 'approve' || action === 'verify')) {
        openReceiptForProof(
          { ...alsoCreateFeeFromProof, officialReceiptNumber: issuedReceiptNo, status: 'Approved', reviewedBy: session?.fullName },
          issuedReceiptNo
        );
      }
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
            Online-only Bursar approval. Approving parent proof slips updates the fees ledger immediately and issues a branded school receipt.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {pendingProofCount > 0 && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500 text-white text-xs font-black shadow-xs">
              <Bell className="w-3.5 h-3.5" />
              {pendingProofCount} New Proof{pendingProofCount === 1 ? '' : 's'} Pending
            </span>
          )}
          {isOfflineBlocked && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-100 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 text-xs font-extrabold">
              <WifiOff className="w-3.5 h-3.5" />
              Approvals Need internet
            </span>
          )}
        </div>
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
          <table className="w-full text-left border-collapse min-w-[920px]">
            <thead>
              <tr className="bg-slate-50 dark:bg-slate-950 text-[11px] font-bold uppercase text-slate-500 border-b border-slate-200 dark:border-slate-800">
                <th className="py-3 px-4">Child / Student</th>
                <th className="py-3 px-4">Parent / Guardian</th>
                <th className="py-3 px-4">Method &amp; Amount</th>
                <th className="py-3 px-4">Reference &amp; Warnings</th>
                <th className="py-3 px-4">Slip</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Actions &amp; Receipt</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-slate-800 text-sm">
              {proofs.length > 0 ? (
                proofs.map((p) => {
                  const dupMsg = p.id ? duplicateProofIds.get(p.id) : p.duplicateWarning;
                  const slipUrl = p.slipR2Key
                    ? getR2FileUrl(p.slipR2Key)
                    : p.proofUrl || (p.slipImage?.startsWith('data:image/') ? p.slipImage : '');
                  const isApproved = p.status === 'Verified' || p.status === 'Approved';
                  const isDone = isApproved || p.status === 'Rejected';
                  const student = studentMap.get(p.studentId);
                  const clsName =
                    p.studentClassName ||
                    (student?.schoolData?.classId !== undefined
                      ? classMap.get(student.schoolData.classId)?.name
                      : undefined) ||
                    'Unassigned';
                  return (
                    <tr key={p.id}>
                      <td className="py-3 px-4">
                        <div className="font-bold text-gray-900 dark:text-white">{p.studentName}</div>
                        <div className="text-xs text-primary font-semibold">{clsName}</div>
                        <div className="text-[11px] text-gray-500">{p.termOrMonth || 'Term Current'} &bull; {p.date}</div>
                      </td>
                      <td className="py-3 px-4 space-y-0.5">
                        <div className="font-bold text-gray-800 dark:text-slate-100 text-xs">{p.submittedBy}</div>
                        {p.submittedByUsername && (
                          <div className="text-[11px] font-mono text-primary">@{p.submittedByUsername}</div>
                        )}
                        {p.submittedByPhone && (
                          <div className="text-[11px] text-gray-500 inline-flex items-center gap-1 mr-2">
                            <Phone className="w-3 h-3" /> {p.submittedByPhone}
                          </div>
                        )}
                        {p.submittedByEmail && (
                          <div className="text-[11px] text-gray-500 flex items-center gap-1 truncate max-w-[180px]">
                            <Mail className="w-3 h-3 shrink-0" /> {p.submittedByEmail}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-black text-gray-900 dark:text-white">
                          {currency} {p.amount.toFixed(2)}
                        </div>
                        <div className="text-xs font-semibold text-primary">{p.method}</div>
                      </td>
                      <td className="py-3 px-4 space-y-1">
                        <code className="bg-gray-100 dark:bg-slate-800 px-2 py-1 rounded font-mono text-xs">{p.reference}</code>
                        {p.officialReceiptNumber && (
                          <div className="text-[11px] font-mono font-bold text-emerald-700 dark:text-emerald-400">
                            Receipt: {p.officialReceiptNumber}
                          </div>
                        )}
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
                            isApproved
                              ? 'bg-emerald-100 text-emerald-800'
                              : p.status === 'Rejected'
                                ? 'bg-rose-100 text-rose-800'
                                : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {isApproved && <CheckCircle className="w-3.5 h-3.5" />}
                          {p.status === 'Pending' && <Clock className="w-3.5 h-3.5" />}
                          {p.status === 'Rejected' && <XCircle className="w-3.5 h-3.5" />}
                          {p.status}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right">
                        {isApproved ? (
                          <button
                            type="button"
                            onClick={() => openReceiptForProof(p)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-primary hover:bg-primary/90 text-white rounded-lg text-xs font-bold transition-colors cursor-pointer"
                          >
                            <Printer className="w-3.5 h-3.5" />
                            Print Receipt
                          </button>
                        ) : !isDone && p.id ? (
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
                        ) : null}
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

      {/* Branded Official Fee Receipt Preview & Print/PDF Modal */}
      {receiptModal && (
        <div
          className="fixed inset-0 bg-black/70 z-[95] flex items-center justify-center p-4 backdrop-blur-xs"
          onClick={() => setReceiptModal(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl max-w-3xl w-full overflow-hidden shadow-2xl flex flex-col max-h-[90vh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="font-black text-base text-slate-900 dark:text-white">
                  Official Branded Receipt &mdash; {receiptModal.receiptNo}
                </h3>
                <p className="text-xs text-slate-500">
                  Student: <strong>{receiptModal.studentName}</strong> &bull; School: {receiptBranding.name}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => receiptIframeRef.current?.contentWindow?.print()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-bold hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5 text-primary" />
                  Print
                </button>
                <button
                  type="button"
                  onClick={() => saveHtmlAsPdfFile(receiptModal.html, receiptModal.filename)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary text-white text-xs font-bold hover:bg-primary/90 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  Download PDF
                </button>
                <button
                  type="button"
                  onClick={() => setReceiptModal(null)}
                  className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  aria-label="Close receipt preview"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 bg-slate-100 dark:bg-slate-950 p-3 overflow-auto">
              <iframe
                ref={receiptIframeRef}
                title={`Receipt ${receiptModal.receiptNo}`}
                srcDoc={receiptModal.html}
                className="w-full h-[520px] bg-white rounded-xl border border-slate-200 dark:border-slate-800"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
