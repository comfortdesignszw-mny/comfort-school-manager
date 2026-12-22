import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db';
import { ShieldCheck, CheckCircle, XCircle, Building2, AlertTriangle } from 'lucide-react';

export default function SuperAdminPortal() {
  const schools = useLiveQuery(() => db.schools.toArray()) || [];
  const [filter, setFilter] = useState<'All' | 'Pending' | 'Approved'>('All');

  const filteredSchools = schools.filter(s => {
    if (filter === 'Pending') return s.status === 'Pending';
    if (filter === 'Approved') return s.status === 'Approved';
    return true;
  });

  const handleApprove = async (id: string) => {
    await db.schools.update(id, { status: 'Approved' });
  };

  const handleSuspend = async (id: string) => {
    await db.schools.update(id, { status: 'Suspended' });
  };

  return (
    <div className="space-y-6">
      <div className="bg-gradient-to-r from-slate-900 to-indigo-950 text-white p-6 rounded-2xl shadow-xl flex justify-between items-center">
        <div>
          <span className="bg-cyan-500/20 text-cyan-400 text-xs px-2.5 py-1 rounded-full font-bold uppercase tracking-wider flex items-center gap-1.5 w-fit mb-2">
            <ShieldCheck className="w-4 h-4" /> Platform Owner Dashboard (Chris)
          </span>
          <h1 className="text-2xl font-black">Multi-School Tenant Management</h1>
          <p className="text-sm text-slate-300 mt-1">Approve new school registrations, monitor subscription tiers, and enforce platform security policies.</p>
        </div>
        <div className="flex gap-2 bg-white/10 p-1 rounded-xl">
          {(['All', 'Pending', 'Approved'] as const).map(tab => (
            <button
              key={tab}
              onClick={() => setFilter(tab)}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                filter === tab ? 'bg-cyan-500 text-white shadow' : 'text-slate-300 hover:bg-white/5'
              }`}
            >
              {tab} ({schools.filter(s => tab === 'All' || s.status === tab).length})
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
        {filteredSchools.map(school => (
          <div key={school.id} className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-6 rounded-2xl shadow-sm flex flex-col justify-between">
            <div>
              <div className="flex justify-between items-start mb-3">
                <div className="w-12 h-12 bg-primary/10 rounded-xl flex items-center justify-center font-bold text-primary">
                  <Building2 className="w-6 h-6" />
                </div>
                <span className={`px-2.5 py-1 rounded-full text-xs font-bold ${
                  school.status === 'Approved' ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300' :
                  school.status === 'Pending' ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300' :
                  'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300'
                }`}>
                  {school.status}
                </span>
              </div>

              <h3 className="text-lg font-black text-gray-900 dark:text-white">{school.name}</h3>
              <p className="text-xs text-gray-500 italic mt-0.5">"{school.motto}"</p>

              <div className="mt-4 pt-4 border-t border-gray-100 dark:border-slate-800 space-y-1.5 text-xs text-gray-600 dark:text-gray-400">
                <p>📍 {school.address}</p>
                <p>📞 {school.phone} | ✉️ {school.email}</p>
                <p>🏫 Level: <strong className="text-gray-800 dark:text-gray-200">{school.level}</strong> ({school.ownership})</p>
                <p>💱 Currency: <strong className="text-gray-800 dark:text-gray-200">{school.currency}</strong></p>
              </div>
            </div>

            <div className="mt-6 pt-4 border-t border-gray-100 dark:border-slate-800 flex justify-end gap-2">
              {school.status === 'Pending' && (
                <button
                  onClick={() => handleApprove(school.id)}
                  className="px-4 py-2 bg-emerald-600 text-white rounded-xl text-xs font-bold hover:bg-emerald-700 transition-colors flex items-center gap-1.5 cursor-pointer"
                >
                  <CheckCircle className="w-4 h-4" /> Approve Tenant
                </button>
              )}
              {school.status === 'Approved' && (
                <button
                  onClick={() => handleSuspend(school.id)}
                  className="px-4 py-2 bg-rose-600 text-white rounded-xl text-xs font-bold hover:bg-rose-700 transition-colors flex items-center gap-1.5 cursor-pointer"
                >
                  <XCircle className="w-4 h-4" /> Suspend
                </button>
              )}
              {school.status === 'Suspended' && (
                <button
                  onClick={() => handleApprove(school.id)}
                  className="px-4 py-2 bg-primary text-white rounded-xl text-xs font-bold hover:bg-primary/95 transition-colors flex items-center gap-1.5 cursor-pointer"
                >
                  Reactivate
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
