import React, { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession, getSettings } from '../db';
import { Users, FileText, CheckCircle, Clock, AlertCircle, Upload, DollarSign } from 'lucide-react';

export default function ParentPortal() {
  const session = getCurrentSession();
  const settings = getSettings(session?.schoolId || 'comfort-academy');
  const [selectedChildId, setSelectedChildId] = useState<number | null>(null);

  // Fetch students linked to parent
  const students = useLiveQuery(async () => {
    if (!session) return [];
    if (session.role === 'Parent' && session.userId) {
      const user = await db.users.get(session.userId);
      if (user?.linkedStudentIds && user.linkedStudentIds.length > 0) {
        return await db.students.where('id').anyOf(user.linkedStudentIds).toArray();
      }
    }
    return await db.students.limit(3).toArray();
  }, [session]) || [];

  const currentChild = students.find(s => s.id === selectedChildId) || students[0];

  // Fee records & payment proofs for current child
  const fees = useLiveQuery(async () => {
    if (!currentChild?.id) return [];
    return await db.fees.where('studentId').equals(currentChild.id).toArray();
  }, [currentChild?.id]) || [];

  const proofs = useLiveQuery(async () => {
    if (!currentChild?.id) return [];
    return await db.paymentProofs.where('studentId').equals(currentChild.id).toArray();
  }, [currentChild?.id]) || [];

  // Form for submitting payment proof
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState<'EcoCash' | 'BankTransfer'>('EcoCash');
  const [reference, setReference] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [successMsg, setSuccessMsg] = useState('');

  const handlePaymentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentChild) return;
    setSubmitting(true);
    try {
      await db.paymentProofs.add({
        schoolId: currentChild.schoolId || 'comfort-academy',
        studentId: currentChild.id!,
        studentName: currentChild.fullName,
        amount: Number(amount),
        method,
        reference,
        status: 'Pending',
        date: new Date().toISOString().split('T')[0],
        submittedBy: session?.fullName || 'Parent'
      });
      setSuccessMsg('Payment proof submitted successfully to the Bursar for verification.');
      setAmount('');
      setReference('');
      setTimeout(() => setSuccessMsg(''), 5000);
    } catch (err) {
      console.error(err);
      alert('Failed to submit payment proof.');
    } finally {
      setSubmitting(false);
    }
  };

  if (students.length === 0) {
    return (
      <div className="p-8 text-center">
        <Users className="w-16 h-16 mx-auto text-gray-400 mb-4" />
        <h2 className="text-xl font-bold text-gray-800 dark:text-white">No Linked Children Found</h2>
        <p className="text-sm text-gray-500 mt-2">Your parent account has no students linked yet. Please contact the school Tenant Admin to link your child.</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="bg-gradient-to-r from-primary to-blue-700 text-white p-6 rounded-2xl shadow-lg flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <span className="bg-white/20 text-xs px-2.5 py-1 rounded-full font-bold uppercase tracking-wider">Parent Portal</span>
          <h1 className="text-2xl font-black mt-2">Welcome, {session?.fullName || 'Parent'}</h1>
          <p className="text-sm text-blue-100 mt-1">Monitor your children's academic performance, attendance, and fee balances.</p>
        </div>

        {students.length > 1 && (
          <div className="flex gap-2 bg-black/20 p-1.5 rounded-xl">
            {students.map(child => (
              <button
                key={child.id}
                onClick={() => setSelectedChildId(child.id!)}
                className={`px-4 py-2 rounded-lg text-sm font-bold transition-all ${
                  (currentChild?.id === child.id) ? 'bg-white text-primary shadow' : 'text-white hover:bg-white/10'
                }`}
              >
                {child.fullName}
              </button>
            ))}
          </div>
        )}
      </div>

      {currentChild && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-1 space-y-6">
            <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm text-center">
              <div className="w-24 h-24 rounded-full mx-auto mb-4 bg-gray-100 dark:bg-slate-800 flex items-center justify-center border-4 border-primary/20 overflow-hidden">
                {currentChild.profilePhoto ? (
                  <img src={currentChild.profilePhoto} alt={currentChild.fullName} className="w-full h-full object-cover" />
                ) : (
                  <span className="text-3xl font-black text-primary">{currentChild.fullName.charAt(0)}</span>
                )}
              </div>
              <h2 className="text-xl font-black text-gray-900 dark:text-white">{currentChild.fullName}</h2>
              <p className="text-xs text-gray-500 font-mono mt-1">{currentChild.nationalId}</p>
              
              <div className="mt-6 pt-6 border-t border-gray-100 dark:border-slate-800 grid grid-cols-2 gap-4 text-left">
                <div>
                  <span className="text-[10px] text-gray-400 uppercase font-bold block">Gender</span>
                  <span className="text-sm font-bold text-gray-800 dark:text-gray-200">{currentChild.gender}</span>
                </div>
                <div>
                  <span className="text-[10px] text-gray-400 uppercase font-bold block">DOB</span>
                  <span className="text-sm font-bold text-gray-800 dark:text-gray-200">{currentChild.dob || 'N/A'}</span>
                </div>
              </div>
            </div>

            <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm">
              <h3 className="font-bold text-base text-gray-900 dark:text-white mb-2 flex items-center gap-2">
                <Upload className="w-5 h-5 text-primary" /> Submit Payment Proof
              </h3>
              <p className="text-xs text-gray-500 mb-4">Upload EcoCash or Bank Transfer reference for Bursar verification.</p>
              
              {successMsg && (
                <div className="mb-4 p-3 bg-emerald-50 text-emerald-800 text-xs rounded-lg border border-emerald-200 font-medium">
                  {successMsg}
                </div>
              )}

              <form onSubmit={handlePaymentSubmit} className="space-y-4">
                <div>
                  <label className="block text-xs font-bold text-gray-600 dark:text-gray-400 uppercase mb-1">Method</label>
                  <select 
                    value={method} 
                    onChange={e => setMethod(e.target.value as any)} 
                    className="input-field text-sm"
                  >
                    <option value="EcoCash">EcoCash Mobile Money</option>
                    <option value="BankTransfer">Bank Transfer / EFT</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-600 dark:text-gray-400 uppercase mb-1">Amount ({settings.currency})</label>
                  <input 
                    required 
                    type="number" 
                    step="0.01" 
                    value={amount} 
                    onChange={e => setAmount(e.target.value)} 
                    placeholder="e.g. 150.00" 
                    className="input-field text-sm" 
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-600 dark:text-gray-400 uppercase mb-1">Confirmation / Ref Code</label>
                  <input 
                    required 
                    type="text" 
                    value={reference} 
                    onChange={e => setReference(e.target.value)} 
                    placeholder="e.g. ECO20260115..." 
                    className="input-field text-sm font-mono" 
                  />
                </div>
                <button 
                  type="submit" 
                  disabled={submitting}
                  className="w-full py-2.5 bg-primary text-white font-bold rounded-xl text-sm shadow hover:bg-primary/95 transition-colors cursor-pointer"
                >
                  {submitting ? 'Submitting...' : 'Submit to Bursar'}
                </button>
              </form>
            </div>
          </div>

          <div className="lg:col-span-2 space-y-6">
            <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm">
              <h3 className="font-bold text-lg text-gray-900 dark:text-white mb-4 flex items-center gap-2">
                <FileText className="w-5 h-5 text-primary" /> Academic Performance & Marks
              </h3>

              {currentChild.schoolData?.marks && Object.keys(currentChild.schoolData.marks).length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  {Object.entries(currentChild.schoolData.marks).map(([subject, score]) => (
                    <div key={subject} className="p-4 bg-gray-50 dark:bg-slate-800/60 rounded-xl border border-gray-150 dark:border-slate-800 flex justify-between items-center">
                      <div>
                        <span className="font-bold text-gray-900 dark:text-white text-base">{subject}</span>
                        <span className="block text-xs text-gray-500 mt-0.5">Continuous Assessment</span>
                      </div>
                      <div className="text-right">
                        <span className="text-xl font-black text-primary dark:text-cyan-400">{score}%</span>
                        <span className={`block text-[10px] font-bold uppercase mt-0.5 ${Number(score) >= 75 ? 'text-emerald-600' : 'text-blue-600'}`}>
                          {Number(score) >= 75 ? 'Distinction' : 'Passed'}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="p-8 text-center bg-gray-50 dark:bg-slate-800/30 rounded-xl border border-dashed border-gray-300 dark:border-slate-700">
                  <p className="text-sm text-gray-500">No published subject marks recorded for this term yet.</p>
                </div>
              )}
            </div>

            <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm space-y-6">
              <div>
                <h3 className="font-bold text-lg text-gray-900 dark:text-white mb-2 flex items-center gap-2">
                  <DollarSign className="w-5 h-5 text-primary" /> Fee Ledger & Statements
                </h3>
                <p className="text-xs text-gray-500">Current billing status and verified payment receipts.</p>
              </div>

              <div className="space-y-3">
                {fees.length > 0 ? fees.map((fee, idx) => (
                  <div key={idx} className="p-4 bg-gray-50 dark:bg-slate-800/60 rounded-xl border border-gray-150 dark:border-slate-800 flex justify-between items-center">
                    <div>
                      <span className="font-bold text-gray-900 dark:text-white text-sm">{fee.termOrMonth}</span>
                      <span className="block text-xs text-gray-500 mt-0.5">Receipt: {fee.receiptNumber || 'Pending verification'}</span>
                    </div>
                    <div className="text-right flex items-center gap-4">
                      <div>
                        <span className="text-base font-black text-gray-900 dark:text-white">{settings.currency} {fee.amount.toFixed(2)}</span>
                      </div>
                      <span className={`px-3 py-1 rounded-full text-xs font-bold ${
                        fee.status === 'Paid' ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300' : 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                      }`}>
                        {fee.status}
                      </span>
                    </div>
                  </div>
                )) : (
                  <p className="text-xs text-gray-500 italic">No fee records found.</p>
                )}
              </div>

              <div>
                <h4 className="font-bold text-sm text-gray-800 dark:text-gray-200 mb-3">Submitted Payment Proofs Status</h4>
                <div className="space-y-2">
                  {proofs.length > 0 ? proofs.map((p, i) => (
                    <div key={i} className="p-3 bg-gray-50 dark:bg-slate-800/40 rounded-xl border text-xs flex justify-between items-center">
                      <div>
                        <span className="font-bold text-gray-900 dark:text-white">{p.method} - Ref: {p.reference}</span>
                        <span className="block text-gray-400 mt-0.5">Amount: {settings.currency} {p.amount} ({p.date})</span>
                      </div>
                      <span className={`px-2.5 py-1 rounded-full font-bold flex items-center gap-1 ${
                        p.status === 'Verified' ? 'bg-emerald-100 text-emerald-800' : p.status === 'Rejected' ? 'bg-rose-100 text-rose-800' : 'bg-amber-100 text-amber-800'
                      }`}>
                        {p.status === 'Verified' && <CheckCircle className="w-3.5 h-3.5" />}
                        {p.status === 'Pending' && <Clock className="w-3.5 h-3.5" />}
                        {p.status === 'Rejected' && <AlertCircle className="w-3.5 h-3.5" />}
                        {p.status}
                      </span>
                    </div>
                  )) : (
                    <p className="text-xs text-gray-400 italic">No payment proofs submitted yet.</p>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
