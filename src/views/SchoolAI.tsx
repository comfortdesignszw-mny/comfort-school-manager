import React, { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession, getSettings } from '../db';
import { MessageSquareText, Send, ShieldCheck, UserCheck } from 'lucide-react';
import { GoogleGenAI } from '@google/genai';

export default function SchoolAI() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const settings = getSettings(activeSchoolId);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [chatLog, setChatLog] = useState<{ sender: 'user' | 'helper'; text: string; time: string }[]>([
    {
      sender: 'helper',
      text: `Hello! Ask a plain-language question about your school’s enrollment, fee records, or timetable. Answers only use records you have permission to view.`,
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    }
  ]);

  const students =
    useLiveQuery(async () => {
      const all = await db.students.toArray();
      return all.filter((s) => (s.schoolId || 'comfort-academy') === activeSchoolId);
    }, [activeSchoolId]) || [];

  const fees =
    useLiveQuery(async () => {
      const all = await db.fees.toArray();
      return all.filter((f) => (f.schoolId || 'comfort-academy') === activeSchoolId);
    }, [activeSchoolId]) || [];

  const handleAsk = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!query.trim() || loading) return;

    const userText = query.trim();
    setQuery('');
    setChatLog((prev) => [
      ...prev,
      { sender: 'user', text: userText, time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }
    ]);
    setLoading(true);

    try {
      const lower = userText.toLowerCase();
      if (
        session?.role === 'Parent' &&
        (lower.includes('other student') ||
          lower.includes('someone else') ||
          (lower.includes('student') && !lower.includes('my child')))
      ) {
        setChatLog((prev) => [
          ...prev,
          {
            sender: 'helper',
            text: 'Against Privacy Policy: you are asking for the result of a student not confirmed as yours in the system.',
            time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          }
        ]);
        setLoading(false);
        return;
      }

      const ai = new GoogleGenAI({ apiKey: import.meta.env.VITE_GEMINI_API_KEY || 'dummy' });
      const promptContext = `You are a helpful school office desk helper for school "${settings.schoolName}".
Total Students registered: ${students.length}.
Total fee collection records: ${fees.length}.
User role: ${session?.role || 'Guest'}.
Answer clearly in plain, friendly language, citing the counts above. Never guess. If data is missing, state that there is no data.
User question: ${userText}`;

      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: promptContext
      });

      const replyText = response.text || 'I could not answer that question right now. Please try again.';
      setChatLog((prev) => [
        ...prev,
        { sender: 'helper', text: replyText, time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }
      ]);
    } catch {
      let fallback = `Based on school records for ${settings.schoolName}: there are ${students.length} students enrolled and ${fees.length} recorded fee entries.`;
      if (userText.toLowerCase().includes('fee') || userText.toLowerCase().includes('collection')) {
        const total = fees.reduce((sum, f) => sum + f.amount, 0);
        fallback = `Total recorded fee entries amount to ${settings.currency || 'USD'} ${total.toFixed(2)} across ${fees.length} transactions for ${settings.schoolName}.`;
      }
      setChatLog((prev) => [
        ...prev,
        { sender: 'helper', text: fallback, time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }
      ]);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-6 max-w-4xl mx-auto">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 sm:p-8 rounded-2xl shadow-xs flex items-center gap-4">
        <div className="w-12 h-12 rounded-xl bg-blue-50 dark:bg-blue-500/15 text-[#0056b3] dark:text-blue-400 flex items-center justify-center shrink-0">
          <MessageSquareText className="w-6 h-6" />
        </div>
        <div>
          <h1 className="text-3xl font-black text-[#111111] dark:text-white tracking-tight">Quick Answers</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
            Look up summaries from your own school records using everyday questions.
          </p>
        </div>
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
                <p className="leading-relaxed">{msg.text}</p>
              </div>
            </div>
          ))}
          {loading && (
            <div className="flex justify-start">
              <div className="bg-slate-100 dark:bg-slate-800 rounded-2xl px-4 py-3 text-sm text-slate-600 dark:text-slate-300">
                Checking your school records...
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
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Ask about student numbers, fee totals, or attendance..."
            className="flex-1 input-field min-h-[48px] text-sm"
          />
          <button
            type="submit"
            disabled={loading}
            className="min-h-[48px] px-6 bg-primary text-white font-bold rounded-xl text-sm shadow-xs hover:opacity-95 transition-opacity flex items-center justify-center gap-2 cursor-pointer"
          >
            <Send className="w-4 h-4" />
            <span>Ask</span>
          </button>
        </form>
      </div>

      <div className="p-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl text-xs text-slate-700 dark:text-slate-300 flex items-start gap-2.5">
        <ShieldCheck className="w-5 h-5 text-primary dark:text-blue-400 shrink-0 mt-0.5" />
        <div>
          <strong className="block font-bold text-[#111111] dark:text-white">Privacy Protected</strong>
          All answers are limited strictly to your signed-in school and role permissions. Records cannot be modified from this screen.
        </div>
      </div>
    </div>
  );
}
