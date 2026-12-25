import React, { useEffect, useState } from 'react';
import { MessageSquareText, Send, ShieldCheck, UserCheck, WifiOff } from 'lucide-react';
import { getCurrentSession, getSettings } from '../db';
import { apiFetch, canCallCloudApi } from '../services/apiClient';
import { getSyncStatus, subscribeSyncStatus, type SyncStatusState } from '../services/syncService';

export default function SchoolAI() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const settings = getSettings(activeSchoolId);
  const [syncStatus, setSyncStatus] = useState<SyncStatusState>(() => getSyncStatus());
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [chatLog, setChatLog] = useState<{ sender: 'user' | 'helper'; text: string; time: string }[]>([
    {
      sender: 'helper',
      text: `Hello! Ask a plain-language question about your school’s enrollment, fee records, assignments, or timetable. Answers come directly from the server using only records you have permission to view.`,
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    },
  ]);

  useEffect(() => {
    return subscribeSyncStatus(setSyncStatus);
  }, []);

  const isOfflineBlocked =
    syncStatus.state === 'offline' ||
    syncStatus.state === 'no-server' ||
    !!syncStatus.noBackend ||
    !canCallCloudApi();

  const handleAsk = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!query.trim() || loading || isOfflineBlocked) return;

    const userText = query.trim();
    setQuery('');
    const nowTime = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    setChatLog((prev) => [...prev, { sender: 'user', text: userText, time: nowTime }]);
    setLoading(true);

    try {
      const res = await apiFetch<{
        answer?: string;
        error?: string;
        readOnly?: boolean;
      }>('/api/ai/ask', {
        method: 'POST',
        body: { prompt: userText, schoolId: activeSchoolId },
        timeoutMs: 25000,
      });

      const replyTime = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      if (!res.ok) {
        setChatLog((prev) => [
          ...prev,
          {
            sender: 'helper',
            text: res.offline
              ? 'Needs internet: The School AI Assistant requires a live connection to the server.'
              : res.error || 'Could not answer that question right now. Please try again.',
            time: replyTime,
          },
        ]);
        return;
      }

      setChatLog((prev) => [
        ...prev,
        {
          sender: 'helper',
          text: res.data?.answer || 'No response returned from the School Assistant.',
          time: replyTime,
        },
      ]);
    } catch {
      setChatLog((prev) => [
        ...prev,
        {
          sender: 'helper',
          text: 'Could not reach the School Assistant right now. Check your internet connection and try again.',
          time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        },
      ]);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-6 max-w-4xl mx-auto">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 sm:p-8 rounded-2xl shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-blue-50 dark:bg-blue-500/15 text-[#0056b3] dark:text-blue-400 flex items-center justify-center shrink-0">
            <MessageSquareText className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-3xl font-black text-[#111111] dark:text-white tracking-tight">Quick Answers</h1>
            <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
              Online-only assistant for {settings.schoolName}. Reads only authorized D1 records for your role.
            </p>
          </div>
        </div>
        {isOfflineBlocked && (
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-100 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 text-xs font-extrabold shrink-0">
            <WifiOff className="w-3.5 h-3.5" />
            Needs internet
          </span>
        )}
      </div>

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xs flex flex-col h-[520px] overflow-hidden">
        <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-4">
          {chatLog.map((msg, i) => (
            <div key={i} className={`flex ${msg.sender === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div
                className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm ${
                  msg.sender === 'user'
                    ? 'bg-primary text-white rounded-br-sm'
                    : 'bg-slate-100 dark:bg-slate-800 text-[#111111] dark:text-slate-100 rounded-bl-sm border border-slate-200 dark:border-slate-700'
                }`}
              >
                <div className="flex items-center gap-1.5 mb-1 text-[10px] opacity-80 font-bold uppercase tracking-wider">
                  {msg.sender === 'helper' ? <MessageSquareText className="w-3.5 h-3.5" /> : <UserCheck className="w-3.5 h-3.5" />}
                  {msg.sender === 'helper' ? 'Records Desk' : 'You'} &bull; {msg.time}
                </div>
                <p className="leading-relaxed whitespace-pre-wrap">{msg.text}</p>
              </div>
            </div>
          ))}
          {loading && (
            <div className="flex justify-start">
              <div className="bg-slate-100 dark:bg-slate-800 rounded-2xl px-4 py-3 text-sm text-slate-600 dark:text-slate-300">
                Checking your authorized cloud records...
              </div>
            </div>
          )}
        </div>

        <form
          onSubmit={handleAsk}
          className="p-4 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-col sm:flex-row gap-3"
        >
          <input
            type="text"
            value={query}
            disabled={isOfflineBlocked || loading}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              isOfflineBlocked
                ? 'Needs internet to ask the School AI Assistant'
                : 'Ask about your school records, fee totals, or attendance...'
            }
            className="flex-1 input-field min-h-[48px] text-sm disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={loading || isOfflineBlocked}
            className="min-h-[48px] px-6 bg-primary text-white font-bold rounded-xl text-sm shadow-xs hover:opacity-95 transition-opacity flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isOfflineBlocked ? <WifiOff className="w-4 h-4" /> : <Send className="w-4 h-4" />}
            <span>{isOfflineBlocked ? 'Needs internet' : 'Ask'}</span>
          </button>
        </form>
      </div>

      <div className="p-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-xs text-slate-700 dark:text-slate-300 flex items-start gap-2.5">
        <ShieldCheck className="w-5 h-5 text-primary dark:text-blue-400 shrink-0 mt-0.5" />
        <div>
          <strong className="block font-bold text-[#111111] dark:text-white">Server-Enforced Read-Only Privacy</strong>
          Questions are answered strictly inside the Cloudflare Worker using your signed-in role and school scope. The AI assistant never leaves your API key on devices and cannot create, approve, or modify records.
        </div>
      </div>
    </div>
  );
}
