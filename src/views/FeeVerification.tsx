import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession, getSettings } from '../db';
import { Banknote, CheckCircle, XCircle, Clock } from 'lucide-react';

export default function FeeVerification() {
  const session = getCurrentSession();
  const settings = getSettings(session?.schoolId || 'comfort-academy');

  const proofs = useLiveQuery(() => db.paymentProofs.toArray()) || [];

  const handleVerify = async (proof: any) => {
    try {
      const receiptNo = `REC-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;
      
      // Update proof status
      await db.paymentProofs.update(proof.id, {
        status: 'Verified',
        verifiedBy: session?.fullName || 'Bursar'
      });

      // Add to fee ledger
      await db.fees.add({
        schoolId: proof.schoolId || 'comfort-academy',
        studentId: proof.studentId,
        studentName: proof.studentName,
        termOrMonth: 'Term Current',
        amount: proof.amount,
        receiptNumber: receiptNo,
        date: new Date().toISOString().split('T')[0],
        status: 'Paid'
      });

      alert(`Payment verified successfully! Official receipt issued: ${receiptNo}`);
    } catch (err) {
      console.error(err);
      alert('Failed to verify payment proof.');
    }
  };

  const handleReject = async (id: number) => {
    const reason = prompt('Enter rejection reason for parent notification:');
    if (!reason) return;
    await db.paymentProofs.update(id, {
      status: 'Rejected',
      rejectReason: reason,
      verifiedBy: session?.fullName || 'Bursar'
    });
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
                        onClick={() => handleReject(p.id!)}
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
    </div>
  );
}
