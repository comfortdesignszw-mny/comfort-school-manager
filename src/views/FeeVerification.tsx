import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession, getSettings } from '../db';
import { Banknote, CheckCircle, XCircle, Clock, ShieldCheck } from 'lucide-react';
import type { PaymentProof, UserRole } from '../types';

const ALLOWED_FEE_VERIFIER_ROLES = new Set<UserRole>(['PlatformOwner', 'TenantAdmin', 'HeadTeacher', 'Bursar']);

export default function FeeVerification() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const canVerifyFees = !!session && ALLOWED_FEE_VERIFIER_ROLES.has(session.role);
  const settings = getSettings(activeSchoolId);

  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [rejectingId, setRejectingId] = useState<number | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  const proofs = useLiveQuery(async () => {
    if (!canVerifyFees) return [];
    const all = await db.paymentProofs.toArray();
    return all.filter((p) => (p.schoolId || 'comfort-academy') === activeSchoolId);
  }, [activeSchoolId, canVerifyFees]) || [];

  if (!canVerifyFees) {
    return (
      <div className="max-w-xl mx-auto p-8 rounded-2xl border border-red-200 dark:border-red-900/40 bg-red-50 dark:bg-red-950/30 text-center space-y-3">
        <ShieldCheck className="w-12 h-12 mx-auto text-red-600 dark:text-red-400" />
        <h2 className="text-xl font-black text-gray-900 dark:text-white">Bursar or Administrator Access Required</h2>
        <p className="text-sm text-gray-600 dark:text-gray-300">
          Only authorized Bursars, Head Teachers, and School Administrators can verify fee payment proofs.
        </p>
      </div>
    );
  }

  const handleVerify = async (proof: PaymentProof) => {
    if (!proof.id) return;
    setFeedback(null);
    try {
      const receiptNo = `REC-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;

      await db.paymentProofs.update(proof.id, {
        status: 'Verified',
        verifiedBy: session?.fullName || 'Bursar',
      });

      await db.fees.add({
        schoolId: proof.schoolId || activeSchoolId,
        studentId: proof.studentId,
        studentName: proof.studentName,
        termOrMonth: 'Term Current',
        amount: proof.amount,
        receiptNumber: receiptNo,
        date: new Date().toISOString().split('T')[0],
        status: 'Paid',
      });

      setFeedback({ type: 'success', text: `Payment verified successfully! Official receipt issued: ${receiptNo}` });
    } catch (err) {
      console.error(err);
      setFeedback({ type: 'error', text: 'Failed to verify payment proof.' });
    }
  };

  const handleConfirmReject = async () => {
    if (!rejectingId || !rejectReason.trim()) return;
    setFeedback(null);
    try {
      await db.paymentProofs.update(rejectingId, {
        status: 'Rejected',
        rejectReason: rejectReason.trim(),
        verifiedBy: session?.fullName || 'Bursar',
      });
      setRejectingId(null);
      setRejectReason('');
      setFeedback({ type: 'success', text: 'Payment proof rejected and reason recorded.' });
    } catch (err) {
      console.error(err);
      setFeedback({ type: 'error', text: 'Failed to reject payment proof.' });
    }
  };

  return (
    <div className="space-y-6">
      <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm flex justify-between items-center">
        <div>
          <span className="bg-primary/10 text-primary text-xs px-2.5 py-1 rounded-full font-bold uppercase tracking-wider">Bursar Workspace</span>
          <h1 className="text-2xl font-black text-gray-900 dark:text-white mt-2">Payment Proof Verification Queue</h1>
          <p className="text-sm text-gray-500 mt-1">Review EcoCash and Bank Transfer slips submitted by parents against bank statements.</p>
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

      <div className="table-container">
        <table>
          <thead>
            <tr>
              <th>Student Name</th>
              <th>Method</th>
              <th>Amount ({settings.currency})</th>
              <th>Reference Code</th>
              <th>Submitted By</th>
              <th>Status</th>
              <th className="text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-slate-800 text-sm">
            {proofs.length > 0 ? proofs.map(p => (
              <tr key={p.id}>
                <td className="font-bold text-gray-900 dark:text-white">{p.studentName}</td>
                <td><span className="font-semibold text-primary">{p.method}</span></td>
                <td className="font-black">${p.amount.toFixed(2)}</td>
                <td><code className="bg-gray-100 dark:bg-slate-800 px-2 py-1 rounded font-mono text-xs">{p.reference}</code></td>
                <td className="text-gray-600 dark:text-gray-400">{p.submittedBy}</td>
                <td>
                  <span className={`px-2.5 py-1 rounded-full text-xs font-bold inline-flex items-center gap-1 ${
                    p.status === 'Verified' ? 'bg-emerald-100 text-emerald-800' : p.status === 'Rejected' ? 'bg-rose-100 text-rose-800' : 'bg-amber-100 text-amber-800'
                  }`}>
                    {p.status === 'Verified' && <CheckCircle className="w-3.5 h-3.5" />}
                    {p.status === 'Pending' && <Clock className="w-3.5 h-3.5" />}
                    {p.status === 'Rejected' && <XCircle className="w-3.5 h-3.5" />}
                    {p.status}
                  </span>
                </td>
                <td className="text-right">
                  {p.status === 'Pending' && (
                    <div className="flex justify-end gap-2">
                      <button
                        onClick={() => handleVerify(p)}
                        className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold transition-colors cursor-pointer"
                      >
                        Verify & Issue Receipt
                      </button>
                      <button
                        onClick={() => {
                          setRejectingId(p.id!);
                          setRejectReason('');
                        }}
                        className="px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold transition-colors cursor-pointer"
                      >
                        Reject
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            )) : (
              <tr>
                <td colSpan={7} className="py-12 text-center text-gray-400">
                  <Banknote className="w-12 h-12 mx-auto mb-2 opacity-50" />
                  No payment verification requests pending.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {rejectingId !== null && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-xs z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-2xl p-6 max-w-md w-full space-y-4 shadow-xl">
            <h3 className="text-lg font-bold text-gray-900 dark:text-white">Reject Payment Proof</h3>
            <p className="text-sm text-gray-500 dark:text-gray-400">Enter the rejection reason for parent notification:</p>
            <textarea
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              rows={3}
              placeholder="e.g., Reference code not found in bank statement"
              className="w-full rounded-xl border border-gray-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-primary"
            />
            <div className="flex justify-end gap-2">
              <button
                onClick={() => {
                  setRejectingId(null);
                  setRejectReason('');
                }}
                className="px-4 py-2 rounded-lg text-sm font-semibold text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={handleConfirmReject}
                disabled={!rejectReason.trim()}
                className="px-4 py-2 rounded-lg text-sm font-bold bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white cursor-pointer"
              >
                Confirm Reject
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
