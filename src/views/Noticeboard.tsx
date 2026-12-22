import React, { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession, getSettings } from '../db';
import { Plus, Trash2, Edit2, Share2, Download, X, Lock } from 'lucide-react';
import { downloadPDF } from '../utils/pdf';
import Tooltip from '../components/Tooltip';

const NOTICE_WRITER_ROLES = new Set([
  'TenantAdmin',
  'HeadTeacher',
  'Teacher',
  'Bursar',
  'PlatformOwner',
]);

export default function Noticeboard() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const canManageNotices = Boolean(session && NOTICE_WRITER_ROLES.has(session.role));

  const [isAdding, setIsAdding] = useState(false);
  const [editingNotice, setEditingNotice] = useState<any | null>(null);

  // Tenant-global read: every signed-in user in this school sees their school's notices
  const notices =
    useLiveQuery(async () => {
      const all = await db.notices.reverse().toArray();
      return all.filter((n) => (n.schoolId || 'comfort-academy') === activeSchoolId);
    }, [activeSchoolId]) || [];

  const deleteNotice = async (id?: number) => {
    if (!canManageNotices || !id) return;
    if (confirm('Are you sure you want to permanently delete this notice?')) {
      await db.notices.delete(id);
    }
  };

  const shareNotice = (notice: any) => {
    const settings = getSettings(activeSchoolId);
    const text = `SCHOOL NOTICE: ${notice.title}\n\nAudience: ${notice.audience}\nDate: ${new Date(notice.date).toLocaleDateString()}\n\n${notice.content}\n\n---\nPublished via ${settings.schoolName}`;

    if (navigator.clipboard) {
      navigator.clipboard.writeText(text);
      alert('Notice details copied to clipboard. You can now paste and share it.');
    } else {
      alert(`Notice text:\n\n${text}`);
    }
  };

  const downloadNoticePDF = (notice: any) => {
    const settings = getSettings(activeSchoolId);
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
            Official announcements shared across everyone in your school.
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

      <div className="grid gap-4">
        {notices.length === 0 ? (
          <div className="py-16 text-center text-slate-600 dark:text-slate-400 bg-white dark:bg-slate-900 rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 font-semibold">
            {canManageNotices
              ? 'No notices published for your school yet. Create one to get started.'
              : 'No school notices have been published yet.'}
          </div>
        ) : (
          notices.map((notice) => (
            <div key={notice.id} className="glass-card relative flex flex-col justify-between group">
              <div>
                <div className="flex flex-wrap items-center gap-2.5 mb-3">
                  <span className="bg-blue-50 dark:bg-blue-500/15 text-[#0056b3] dark:text-blue-300 border border-blue-200 dark:border-blue-500/25 px-2.5 py-1 rounded-full text-xs font-bold uppercase tracking-wider">
                    {notice.audience}
                  </span>
                  <span className="text-xs text-slate-600 dark:text-slate-400 font-semibold uppercase">
                    {new Date(notice.date).toLocaleDateString()}
                  </span>
                  <span className="text-xs text-slate-600 dark:text-slate-400 font-semibold">
                    &bull; By {notice.author}
                  </span>
                </div>
                <h3 className="text-xl font-extrabold text-[#111111] dark:text-white mb-2">{notice.title}</h3>
                <p className="text-base text-slate-800 dark:text-slate-200 whitespace-pre-wrap leading-relaxed">
                  {notice.content}
                </p>
              </div>

              <div className="mt-6 pt-4 border-t border-slate-200 dark:border-slate-800 flex flex-wrap justify-end gap-2 shrink-0">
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

                <Tooltip content="Copy notice text for sharing">
                  <button
                    onClick={() => shareNotice(notice)}
                    className="min-h-[40px] px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 bg-white dark:bg-slate-800 text-[#111111] dark:text-slate-200 hover:bg-primary hover:text-white transition-colors border border-slate-300 dark:border-slate-700 cursor-pointer"
                  >
                    <Share2 className="w-3.5 h-3.5" /> Share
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

                {canManageNotices && (
                  <>
                    <div className="w-px h-6 bg-slate-200 dark:bg-slate-700 self-center mx-1 hidden sm:block"></div>
                    <Tooltip content="Permanently delete announcement">
                      <button
                        onClick={() => deleteNotice(notice.id)}
                        className="min-h-[40px] px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 bg-red-50 dark:bg-red-500/10 text-[#B00020] dark:text-red-400 hover:bg-[#B00020] hover:text-white border border-red-200 dark:border-red-500/25 transition-all cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" /> Delete
                      </button>
                    </Tooltip>
                  </>
                )}
              </div>
            </div>
          ))
        )}
      </div>

      {canManageNotices && (isAdding || editingNotice) && (
        <NoticeModal
          schoolId={activeSchoolId}
          authorName={session?.fullName || 'Staff'}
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
}: {
  onClose: () => void;
  notice?: any;
  schoolId: string;
  authorName: string;
}) {
  const [title, setTitle] = useState(notice?.title || '');
  const [content, setContent] = useState(notice?.content || '');
  const [audience, setAudience] = useState<'All' | 'Parents' | 'Teachers' | 'Students'>(notice?.audience || 'All');

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (notice?.id) {
      await db.notices.update(notice.id, {
        schoolId,
        title: title.trim(),
        content: content.trim(),
        audience,
        date: notice.date || new Date().toISOString(),
      });
    } else {
      await db.notices.add({
        schoolId,
        title: title.trim(),
        content: content.trim(),
        audience,
        author: authorName,
        date: new Date().toISOString(),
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
