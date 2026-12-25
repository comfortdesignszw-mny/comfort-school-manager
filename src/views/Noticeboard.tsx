import React, { useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession, getSettings } from '../db';
import {
  Plus,
  Trash2,
  Edit2,
  Share2,
  Download,
  X,
  Lock,
  Sparkles,
  CheckCircle2,
  DollarSign,
  Award,
  Clock,
} from 'lucide-react';
import type { Notice } from '../types';
import { buildWhatsAppShareUrl, downloadPDF } from '../utils/pdf';
import Tooltip from '../components/Tooltip';

const NOTICE_WRITER_ROLES = new Set([
  'PlatformOwner',
  'TenantAdmin',
  'HeadTeacher',
  'Teacher',
  'Bursar',
]);

const CATEGORY_BADGE: Record<string, { label: string; cls: string }> = {
  fee_balance: {
    label: 'Fee Balance Alert',
    cls: 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-500/30',
  },
  result: {
    label: 'Published Results',
    cls: 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-500/30',
  },
  deadline: {
    label: 'Assignment Deadline',
    cls: 'bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-500/30',
  },
  general: {
    label: 'School Notice',
    cls: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700',
  },
};

export default function Noticeboard() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const canManageNotices = Boolean(session && NOTICE_WRITER_ROLES.has(session.role));
  const settings = getSettings(activeSchoolId);

  const [isAdding, setIsAdding] = useState(false);
  const [editingNotice, setEditingNotice] = useState<Notice | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);
  const [statusBanner, setStatusBanner] = useState<string>('');
  const [categoryFilter, setCategoryFilter] = useState<'all' | 'general' | 'fee_balance' | 'result' | 'deadline'>('all');
  const [generatingAuto, setGeneratingAuto] = useState<string | null>(null);

  const currentUser = useLiveQuery(
    () => (session?.userId ? db.users.get(session.userId) : undefined),
    [session?.userId]
  );

  // Role & audience scoped notices inside activeSchoolId
  const rawNotices =
    useLiveQuery(async () => {
      const all = await db.notices.reverse().toArray();
      return all.filter((n) => (n.schoolId || 'comfort-academy') === activeSchoolId);
    }, [activeSchoolId]) || [];

  const notices = useMemo(() => {
    const linkedIds = new Set(currentUser?.linkedStudentIds || session?.linkedStudentIds || []);
    return rawNotices.filter((n) => {
      if (categoryFilter !== 'all' && (n.category || 'general') !== categoryFilter) return false;
      if (session?.role === 'Student') {
        if (n.audience !== 'All' && n.audience !== 'Students') return false;
        if (n.targetStudentIds && n.targetStudentIds.length > 0 && linkedIds.size > 0) {
          if (!n.targetStudentIds.some((id) => linkedIds.has(id))) return false;
        }
      } else if (session?.role === 'Parent') {
        if (n.audience !== 'All' && n.audience !== 'Parents') return false;
        if (n.targetStudentIds && n.targetStudentIds.length > 0 && linkedIds.size > 0) {
          if (!n.targetStudentIds.some((id) => linkedIds.has(id))) return false;
        }
      } else if (session?.role === 'Teacher') {
        if (n.audience === 'Parents' || n.audience === 'Students') return true;
      }
      return true;
    });
  }, [rawNotices, categoryFilter, session?.role, currentUser?.linkedStudentIds, session?.linkedStudentIds]);

  const currentReaderId = session?.userId || session?.username || 'local-user';

  const isNoticeRead = (notice: Notice) =>
    Array.isArray(notice.readBy) && notice.readBy.includes(currentReaderId);

  const unreadCount = useMemo(
    () => notices.filter((n) => !isNoticeRead(n)).length,
    [notices, currentReaderId]
  );

  const markNoticeRead = async (notice: Notice) => {
    if (!notice.id || isNoticeRead(notice)) return;
    const nextReadBy = [...(notice.readBy || []), currentReaderId];
    await db.notices.put({
      ...notice,
      readBy: nextReadBy,
      updatedAt: new Date().toISOString(),
    });
  };

  const markAllNoticesRead = async () => {
    const unread = notices.filter((n) => n.id && !isNoticeRead(n));
    for (const n of unread) {
      await db.notices.put({
        ...n,
        readBy: [...(n.readBy || []), currentReaderId],
        updatedAt: new Date().toISOString(),
      });
    }
    if (unread.length > 0) {
      showTempBanner(`Marked ${unread.length} notice${unread.length === 1 ? '' : 's'} as read.`);
    }
  };

  const showTempBanner = (msg: string) => {
    setStatusBanner(msg);
    setTimeout(() => setStatusBanner(''), 4000);
  };

  const confirmDeleteNotice = async () => {
    if (!canManageNotices || !deleteConfirmId) return;
    await db.notices.delete(deleteConfirmId);
    setDeleteConfirmId(null);
    showTempBanner('Notice deleted.');
  };

  const copyNoticeText = (notice: Notice) => {
    const text = `SCHOOL NOTICE: ${notice.title}\n\nAudience: ${notice.audience}\nDate: ${new Date(notice.date).toLocaleDateString()}\n\n${notice.content}\n\n---\nPublished via ${settings.schoolName}`;
    if (navigator.clipboard) {
      void navigator.clipboard.writeText(text);
    }
    showTempBanner('Notice copied to clipboard.');
  };

  const generateAutomatedNotices = async (kind: 'fee_balance' | 'result' | 'deadline') => {
    if (!canManageNotices) return;
    setGeneratingAuto(kind);
    try {
      const todayIso = new Date().toISOString();
      const currency = settings.currency || 'USD';
      const standardFee = Number(settings.standardFeeAmount || 450);

      if (kind === 'fee_balance') {
        const [students, fees] = await Promise.all([
          db.students.toArray(),
          db.fees.toArray(),
        ]);
        const schoolStudents = students.filter((s) => (s.schoolId || activeSchoolId) === activeSchoolId);
        const schoolFees = fees.filter(
          (f) => (f.schoolId || activeSchoolId) === activeSchoolId && f.reversalStatus !== 'Reversed'
        );

        const owing: Array<{ id: number; name: string; balance: number }> = [];
        for (const st of schoolStudents) {
          if (!st.id) continue;
          const stFees = schoolFees.filter((f) => f.studentId === st.id);
          const paid = stFees
            .filter((f) => f.status === 'Paid' || f.status === 'Partial')
            .reduce((sum, f) => sum + Number(f.amount || 0), 0);
          const expected =
            stFees.reduce((max, f) => Math.max(max, Number(f.expectedAmount || 0)), 0) || standardFee;
          const bal = Math.max(0, expected - paid);
          if (bal > 0) owing.push({ id: st.id, name: st.fullName, balance: bal });
        }

        await db.notices.add({
          schoolId: activeSchoolId,
          date: todayIso,
          author: session?.fullName || 'Accounts Office',
          authorId: session?.userId,
          title: 'Fee Balance Reminder — Term Fees Settlement',
          audience: 'Parents',
          category: 'fee_balance',
          targetStudentIds: owing.length > 0 ? owing.map((o) => o.id) : undefined,
          content:
            owing.length > 0
              ? `Dear Parents & Guardians,\n\nThis is a friendly reminder regarding outstanding school fee balances for ${owing.length} student(s). Kindly settle balances via the Bursar's office or upload EcoCash / bank proof in your Parent Portal.\n\nReference total standard fee: ${currency} ${standardFee.toFixed(2)}.`
              : `Dear Parents & Guardians,\n\nPlease review your child's latest fee statement in the Parent Portal to confirm all current term installments are verified.`,
          version: 1,
          updatedAt: todayIso,
        });
        showTempBanner(`Published Fee Balance Notice${owing.length > 0 ? ` targeting ${owing.length} owing student(s)` : ''}.`);
      } else if (kind === 'result') {
        const students = (await db.students.toArray()).filter(
          (s) => (s.schoolId || activeSchoolId) === activeSchoolId
        );
        const withMarks = students.filter(
          (s) => s.id && s.schoolData?.marks && Object.keys(s.schoolData.marks).length > 0
        );
        await db.notices.add({
          schoolId: activeSchoolId,
          date: todayIso,
          author: session?.fullName || 'Academic Office',
          authorId: session?.userId,
          title: 'Assessment Marks & Results Published',
          audience: 'All',
          category: 'result',
          targetStudentIds: withMarks.length > 0 ? withMarks.map((s) => s.id!) : undefined,
          content: `Students and Parents can now view newly published subject results and graded coursework inside the Student Portal and Parent Portal.\n\nIf you have any questions about an assessment mark, please reach out to your subject or class teacher.`,
          version: 1,
          updatedAt: todayIso,
        });
        showTempBanner('Published Results Notification.');
      } else if (kind === 'deadline') {
        const now = new Date();
        const horizon = new Date(now.getTime() + 14 * 86400 * 1000).toISOString().slice(0, 10);
        const todayStr = now.toISOString().slice(0, 10);
        const upcoming = (await db.assignments.toArray())
          .filter(
            (a) =>
              (a.schoolId || activeSchoolId) === activeSchoolId &&
              a.dueDate >= todayStr &&
              a.dueDate <= horizon
          )
          .sort((a, b) => a.dueDate.localeCompare(b.dueDate));

        const lines =
          upcoming.length > 0
            ? upcoming
                .slice(0, 8)
                .map((a) => `• ${a.subject}: ${a.title} (Due ${a.dueDate})`)
                .join('\n')
            : 'Check the Student Portal Assignments tab for upcoming classwork submission dates.';

        await db.notices.add({
          schoolId: activeSchoolId,
          date: todayIso,
          author: session?.fullName || 'Academic Staff',
          authorId: session?.userId,
          title: 'Upcoming Assignment Deadlines',
          audience: 'Students',
          category: 'deadline',
          content: `Attention Students,\n\nPlease complete and submit the following assignments on or before their due dates (offline answers queue automatically and sync with device timestamp):\n\n${lines}`,
          version: 1,
          updatedAt: todayIso,
        });
        showTempBanner(`Published Assignment Deadlines Notice (${upcoming.length} upcoming).`);
      }
    } finally {
      setGeneratingAuto(null);
    }
  };

  const downloadNoticePDF = (notice: Notice) => {
    const html = `
      <!DOCTYPE html>
      <html>
        <head>
          <title>${notice.title}</title>
          <style>
            body { font-family: Inter, system-ui, -apple-system, sans-serif; color: #111111; line-height: 1.6; padding: 40px; max-width: 650px; margin: 0 auto; }
            .header { display: flex; align-items: center; border-bottom: 2px solid ${settings.themeColor || '#0056b3'}; padding-bottom: 20px; margin-bottom: 30px; }
            .logo { height: 50px; width: 50px; object-fit: contain; margin-right: 15px; }
            .school-info h1 { margin: 0; font-size: 22px; color: ${settings.themeColor || '#0056b3'}; }
            .school-info p { margin: 3px 0 0 0; color: #475569; font-size: 13px; }
            .metadata { font-size: 13px; color: #334155; background: #F8FAFC; padding: 12px 16px; border-radius: 8px; margin: 20px 0; border-left: 4px solid ${settings.themeColor || '#0056b3'}; }
            .content { font-size: 15px; color: #111111; white-space: pre-wrap; margin-top: 25px; line-height: 1.7; }
            .footer { margin-top: 50px; border-top: 1px solid #E2E8F0; padding-top: 20px; text-align: center; color: #64748B; font-size: 11px; }
          </style>
        </head>
        <body>
          <div class="header">
            ${settings.schoolLogo ? `<img src="${settings.schoolLogo}" class="logo" />` : ''}
            <div class="school-info">
              <h1>${settings.schoolName || 'School Manager'}</h1>
              <p>${settings.schoolMotto || 'Excellence in Education'}</p>
              ${settings.schoolAddress ? `<p>${settings.schoolAddress}</p>` : ''}
            </div>
          </div>
          <h2 style="font-size: 24px; color: #111111; font-weight: 800; margin-bottom: 10px;">${notice.title}</h2>
          <div class="metadata">
            <strong>Target Audience:</strong> ${notice.audience} &nbsp;&bull;&nbsp;
            <strong>Date Published:</strong> ${new Date(notice.date).toLocaleDateString()} &nbsp;&bull;&nbsp;
            <strong>Publisher:</strong> ${notice.author}
          </div>
          <div class="content">${notice.content}</div>
          <div class="footer">
            Generated via Comfort School Manager Noticeboard &bull; ${new Date().toLocaleDateString()}
          </div>
        </body>
      </html>
    `;
    downloadPDF(html, `Notice_${notice.title.toLowerCase().replace(/\s+/g, '_')}.pdf`);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-4">
        <div>
          <h2 className="text-3xl font-black text-[#111111] dark:text-white tracking-tight">School Noticeboard</h2>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            Official announcements, fee balance alerts, published results, and assignment deadlines.
            {!canManageNotices && (
              <span className="inline-flex items-center gap-1 ml-2 text-xs font-bold text-slate-600 dark:text-slate-300">
                <Lock className="w-3.5 h-3.5" /> Read-only access
              </span>
            )}
          </p>
        </div>

        {canManageNotices && (
          <button
            onClick={() => setIsAdding(true)}
            className="min-h-[48px] bg-primary text-white px-5 py-2.5 rounded-xl font-bold flex items-center justify-center gap-2 hover:opacity-95 transition-all text-sm shadow-sm cursor-pointer self-start sm:self-auto"
          >
            <Plus className="w-5 h-5" />
            New Notice
          </button>
        )}
      </div>

      {statusBanner && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-700/40 text-xs font-bold text-emerald-800 dark:text-emerald-300 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{statusBanner}</span>
        </div>
      )}

      {/* Quick Automated Notices Panel for Staff */}
      {canManageNotices && (
        <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs font-extrabold text-[#111111] dark:text-white">
            <Sparkles className="w-4 h-4 text-primary shrink-0" />
            <span>Quick Automated Notices:</span>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={generatingAuto !== null}
              onClick={() => void generateAutomatedNotices('fee_balance')}
              className="px-3 py-1.5 rounded-lg bg-rose-50 dark:bg-rose-500/15 border border-rose-200 dark:border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs font-bold flex items-center gap-1.5 hover:bg-rose-100 cursor-pointer disabled:opacity-50"
            >
              <DollarSign className="w-3.5 h-3.5" /> Fee Balance Alert
            </button>
            <button
              type="button"
              disabled={generatingAuto !== null}
              onClick={() => void generateAutomatedNotices('result')}
              className="px-3 py-1.5 rounded-lg bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200 dark:border-emerald-500/30 text-emerald-700 dark:text-emerald-300 text-xs font-bold flex items-center gap-1.5 hover:bg-emerald-100 cursor-pointer disabled:opacity-50"
            >
              <Award className="w-3.5 h-3.5" /> Results Published
            </button>
            <button
              type="button"
              disabled={generatingAuto !== null}
              onClick={() => void generateAutomatedNotices('deadline')}
              className="px-3 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-500/15 border border-amber-200 dark:border-amber-500/30 text-amber-800 dark:text-amber-300 text-xs font-bold flex items-center gap-1.5 hover:bg-amber-100 cursor-pointer disabled:opacity-50"
            >
              <Clock className="w-3.5 h-3.5" /> Assignment Deadlines
            </button>
          </div>
        </div>
      )}

      {/* Category Filter + Unread Tracker */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          {(
            [
              { id: 'all', label: 'All Notices' },
              { id: 'fee_balance', label: 'Fee Balances' },
              { id: 'result', label: 'Results' },
              { id: 'deadline', label: 'Deadlines' },
              { id: 'general', label: 'General' },
            ] as const
          ).map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => setCategoryFilter(c.id)}
              className={`glow-interactive px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer ${
                categoryFilter === c.id
                  ? 'bg-primary text-white'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
              }`}
            >
              {c.label}
            </button>
          ))}
        </div>
        {unreadCount > 0 && (
          <div className="flex items-center gap-2">
            <span className="px-2.5 py-1 rounded-full bg-rose-600 text-white text-xs font-black">
              {unreadCount} Unread
            </span>
            <button
              type="button"
              onClick={() => void markAllNoticesRead()}
              className="glow-interactive px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-bold text-slate-700 dark:text-slate-200 cursor-pointer"
            >
              Mark All Read
            </button>
          </div>
        )}
      </div>

      <div className="grid gap-4">
        {notices.length === 0 ? (
          <div className="py-16 text-center text-slate-600 dark:text-slate-400 bg-white dark:bg-slate-900 rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 font-semibold">
            {canManageNotices
              ? 'No notices in this category yet. Create one to notify your school.'
              : 'No notices in this category yet.'}
          </div>
        ) : (
          notices.map((notice) => {
            const cat = CATEGORY_BADGE[notice.category || 'general'] || CATEGORY_BADGE.general;
            const waText = `*${notice.title}* (${settings.schoolName})\nAudience: ${notice.audience}\n\n${notice.content}`;
            const read = isNoticeRead(notice);
            const readCount = Array.isArray(notice.readBy) ? notice.readBy.length : 0;
            return (
              <div
                key={notice.id}
                className={`glass-card relative flex flex-col justify-between group ${
                  !read ? 'ring-2 ring-rose-500/25 border-rose-200 dark:border-rose-800/60' : ''
                }`}
              >
                <div>
                  <div className="flex flex-wrap items-center gap-2 mb-3">
                    {!read && (
                      <span className="bg-rose-600 text-white px-2 py-0.5 rounded-full text-[10px] font-black uppercase">
                        Unread
                      </span>
                    )}
                    <span className="bg-blue-50 dark:bg-blue-500/15 text-[#0056b3] dark:text-blue-300 border border-blue-200 dark:border-blue-500/25 px-2.5 py-1 rounded-full text-xs font-bold uppercase tracking-wider">
                      {notice.audience}
                    </span>
                    <span className={`px-2.5 py-1 rounded-full text-xs font-bold border ${cat.cls}`}>
                      {cat.label}
                    </span>
                    <span className="text-xs text-slate-600 dark:text-slate-400 font-semibold uppercase">
                      {new Date(notice.date).toLocaleDateString()}
                    </span>
                    <span className="text-xs text-slate-600 dark:text-slate-400 font-semibold">
                      &bull; By {notice.author}
                    </span>
                    {canManageNotices && readCount > 0 && (
                      <span className="text-xs font-bold text-emerald-700 dark:text-emerald-400">
                        &bull; Read by {readCount}
                      </span>
                    )}
                  </div>
                  <h3 className="text-xl font-extrabold text-[#111111] dark:text-white mb-2">{notice.title}</h3>
                  <p className="text-base text-slate-800 dark:text-slate-200 whitespace-pre-wrap leading-relaxed">
                    {notice.content}
                  </p>
                </div>

                <div className="mt-6 pt-4 border-t border-slate-200 dark:border-slate-800 flex flex-wrap justify-end gap-2 shrink-0">
                  {!read ? (
                    <button
                      type="button"
                      onClick={() => void markNoticeRead(notice)}
                      className="glow-interactive min-h-[40px] px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 bg-rose-50 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800 cursor-pointer"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" /> Mark Read
                    </button>
                  ) : (
                    <span className="min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                      <CheckCircle2 className="w-3.5 h-3.5" /> Read
                    </span>
                  )}
                  {canManageNotices && (
                    <Tooltip content="Edit announcement notice">
                      <button
                        onClick={() => setEditingNotice(notice)}
                        className="min-h-[40px] px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 bg-white dark:bg-slate-800 text-[#111111] dark:text-slate-200 hover:bg-primary hover:text-white transition-colors border border-slate-300 dark:border-slate-700 cursor-pointer"
                      >
                        <Edit2 className="w-3.5 h-3.5" /> Edit
                      </button>
                    </Tooltip>
                  )}

                  <a
                    href={buildWhatsAppShareUrl(waText)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-h-[40px] px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-600 hover:text-white transition-colors border border-emerald-200 dark:border-emerald-500/30"
                  >
                    <Share2 className="w-3.5 h-3.5" /> WhatsApp
                  </a>

                  <Tooltip content="Copy notice text for sharing">
                    <button
                      onClick={() => copyNoticeText(notice)}
                      className="min-h-[40px] px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 bg-white dark:bg-slate-800 text-[#111111] dark:text-slate-200 hover:bg-primary hover:text-white transition-colors border border-slate-300 dark:border-slate-700 cursor-pointer"
                    >
                      <Share2 className="w-3.5 h-3.5" /> Copy
                    </button>
                  </Tooltip>

                  <Tooltip content="Export notice to PDF">
                    <button
                      onClick={() => downloadNoticePDF(notice)}
                      className="min-h-[40px] px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 bg-white dark:bg-slate-800 text-[#111111] dark:text-slate-200 hover:bg-primary hover:text-white transition-colors border border-slate-300 dark:border-slate-700 cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" /> PDF
                    </button>
                  </Tooltip>

                  {canManageNotices && notice.id && (
                    <>
                      <div className="w-px h-6 bg-slate-200 dark:bg-slate-700 self-center mx-1 hidden sm:block"></div>
                      <Tooltip content="Permanently delete announcement">
                        <button
                          onClick={() => setDeleteConfirmId(notice.id!)}
                          className="min-h-[40px] px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 bg-red-50 dark:bg-red-500/10 text-[#B00020] dark:text-red-400 hover:bg-[#B00020] hover:text-white border border-red-200 dark:border-red-500/25 transition-all cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" /> Delete
                        </button>
                      </Tooltip>
                    </>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {deleteConfirmId !== null && (
        <div
          className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4"
          onClick={() => setDeleteConfirmId(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl max-w-sm w-full p-6 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-black text-[#111111] dark:text-white">Delete Notice?</h3>
            <p className="text-xs text-slate-600 dark:text-slate-300">
              This will permanently remove this notice for everyone in your school.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteConfirmId(null)}
                className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void confirmDeleteNotice()}
                className="px-4 py-2 rounded-xl bg-rose-600 text-white text-xs font-extrabold cursor-pointer"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {canManageNotices && (isAdding || editingNotice) && (
        <NoticeModal
          schoolId={activeSchoolId}
          authorName={session?.fullName || 'Staff'}
          authorId={session?.userId}
          notice={editingNotice}
          onClose={() => {
            setIsAdding(false);
            setEditingNotice(null);
          }}
        />
      )}
    </div>
  );
}

function NoticeModal({
  onClose,
  notice,
  schoolId,
  authorName,
  authorId,
}: {
  onClose: () => void;
  notice?: Notice | null;
  schoolId: string;
  authorName: string;
  authorId?: string;
}) {
  const [title, setTitle] = useState(notice?.title || '');
  const [content, setContent] = useState(notice?.content || '');
  const [audience, setAudience] = useState<'All' | 'Parents' | 'Teachers' | 'Students'>(notice?.audience || 'All');
  const [category, setCategory] = useState<'general' | 'fee_balance' | 'result' | 'deadline'>(notice?.category || 'general');

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const now = new Date().toISOString();
    if (notice?.id) {
      await db.notices.update(notice.id, {
        schoolId,
        title: title.trim(),
        content: content.trim(),
        audience,
        category,
        date: notice.date || now,
        updatedAt: now,
      });
    } else {
      await db.notices.add({
        schoolId,
        title: title.trim(),
        content: content.trim(),
        audience,
        category,
        author: authorName,
        authorId,
        date: now,
        version: 1,
        updatedAt: now,
      });
    }
    onClose();
  };

  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-xl w-full max-w-lg flex flex-col max-h-[85vh] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex justify-between items-center p-5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
          <h3 className="font-black text-lg text-[#111111] dark:text-white">
            {notice ? 'Edit Published Notice' : 'Post New Notice'}
          </h3>
          <button
            onClick={onClose}
            className="text-slate-500 hover:text-[#111111] dark:hover:text-white cursor-pointer p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
            aria-label="Close modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        <form onSubmit={handleSave} className="flex-1 flex flex-col min-h-0">
          <div className="p-6 space-y-4 overflow-y-auto flex-1 min-h-0 text-left">
            <div>
              <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 uppercase tracking-wider mb-1">
                Title
              </label>
              <input
                required
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="input-field min-h-[48px]"
                placeholder="e.g. Term end examinations schedule"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 uppercase tracking-wider mb-1">
                  Audience
                </label>
                <select
                  value={audience}
                  onChange={(e) => setAudience(e.target.value as any)}
                  className="input-field min-h-[48px]"
                >
                  <option value="All">All School Members</option>
                  <option value="Parents">Parents &amp; Guardians</option>
                  <option value="Teachers">Teachers &amp; Staff</option>
                  <option value="Students">Students</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 uppercase tracking-wider mb-1">
                  Category
                </label>
                <select
                  value={category}
                  onChange={(e) => setCategory(e.target.value as any)}
                  className="input-field min-h-[48px]"
                >
                  <option value="general">General Notice</option>
                  <option value="fee_balance">Fee Balance Alert</option>
                  <option value="result">Results Published</option>
                  <option value="deadline">Assignment Deadline</option>
                </select>
              </div>
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 uppercase tracking-wider mb-1">
                Announcement Message
              </label>
              <textarea
                required
                rows={5}
                value={content}
                onChange={(e) => setContent(e.target.value)}
                className="input-field"
                placeholder="Write clear notice details..."
              />
            </div>
          </div>
          <div className="flex justify-end gap-3 p-5 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shrink-0">
            <button
              onClick={onClose}
              type="button"
              className="min-h-[44px] px-4 py-2 border border-slate-300 dark:border-slate-700 rounded-xl text-sm font-bold text-[#111111] dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="min-h-[44px] px-5 py-2 bg-primary text-white text-sm font-bold rounded-xl hover:opacity-95 transition-opacity cursor-pointer"
            >
              {notice ? 'Save Changes' : 'Publish Notice'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
