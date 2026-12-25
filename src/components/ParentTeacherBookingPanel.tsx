import React, { useMemo, useState } from 'react';
import { CalendarClock, CheckCircle2, XCircle, Plus, Clock } from 'lucide-react';
import type { ParentTeacherBooking, Student } from '../types';
import { getCurrentSession } from '../db';

function storageKey(schoolId: string): string {
  return `pt_bookings_${schoolId}`;
}

function loadBookings(schoolId: string): ParentTeacherBooking[] {
  try {
    const raw = localStorage.getItem(storageKey(schoolId));
    if (raw) {
      const parsed = JSON.parse(raw) as ParentTeacherBooking[];
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {
    // ignore storage errors
  }
  return [];
}

const STATUS_STYLE: Record<ParentTeacherBooking['status'], string> = {
  Requested: 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300',
  Confirmed: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300',
  Declined: 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300',
  Completed: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
};

export default function ParentTeacherBookingPanel({
  schoolId,
  currentChild,
  defaultTeacherName,
}: {
  schoolId: string;
  currentChild?: Student;
  defaultTeacherName?: string;
}) {
  const session = getCurrentSession();
  const isStaffManager =
    !!session?.role && ['PlatformOwner', 'TenantAdmin', 'HeadTeacher', 'Teacher'].includes(session.role);

  const [bookings, setBookings] = useState<ParentTeacherBooking[]>(() => loadBookings(schoolId));
  const [showForm, setShowForm] = useState(false);
  const [teacherName, setTeacherName] = useState(defaultTeacherName || 'Class Teacher');
  const [date, setDate] = useState(() => new Date(Date.now() + 86400000).toISOString().slice(0, 10));
  const [timeSlot, setTimeSlot] = useState('14:30 - 15:00');
  const [topic, setTopic] = useState('');

  const persist = (next: ParentTeacherBooking[]) => {
    setBookings(next);
    try {
      localStorage.setItem(storageKey(schoolId), JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
  };

  const visibleBookings = useMemo(() => {
    if (isStaffManager) return bookings;
    return bookings.filter(
      (b) =>
        b.parentUserId === session?.userId ||
        (currentChild?.id !== undefined && b.studentId === currentChild.id)
    );
  }, [bookings, isStaffManager, session?.userId, currentChild?.id]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentChild?.id || !topic.trim()) return;
    const now = new Date().toISOString();
    const item: ParentTeacherBooking = {
      id: `ptb-${Date.now()}`,
      schoolId,
      studentId: currentChild.id,
      studentName: currentChild.fullName,
      parentUserId: session?.userId || 'parent',
      parentName: session?.fullName || 'Parent / Guardian',
      teacherName: teacherName.trim() || 'Class Teacher',
      date,
      timeSlot: timeSlot.trim() || '14:30 - 15:00',
      topic: topic.trim(),
      status: 'Requested',
      createdAt: now,
      updatedAt: now,
    };
    persist([item, ...bookings]);
    setTopic('');
    setShowForm(false);
  };

  const updateStatus = (id: string, status: ParentTeacherBooking['status']) => {
    persist(
      bookings.map((b) =>
        b.id === id ? { ...b, status, updatedAt: new Date().toISOString() } : b
      )
    );
  };

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <CalendarClock className="w-5 h-5 text-primary" />
          <div>
            <h3 className="font-black text-base text-[#111111] dark:text-white">
              Parent-Teacher Consultation Bookings
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Schedule a quick 1-on-1 meeting with the class or subject teacher.
            </p>
          </div>
        </div>
        {currentChild && (
          <button
            type="button"
            onClick={() => setShowForm((v) => !v)}
            className="glow-interactive inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary text-white text-xs font-extrabold cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            {showForm ? 'Close Form' : 'Request Meeting'}
          </button>
        )}
      </div>

      {showForm && currentChild && (
        <form onSubmit={handleSubmit} className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 grid grid-cols-1 sm:grid-cols-2 gap-3">
          <input
            type="text"
            value={teacherName}
            onChange={(e) => setTeacherName(e.target.value)}
            placeholder="Teacher name"
            className="input-field py-2 text-sm"
          />
          <input
            type="date"
            required
            value={date}
            onChange={(e) => setDate(e.target.value)}
            className="input-field py-2 text-sm"
          />
          <select
            value={timeSlot}
            onChange={(e) => setTimeSlot(e.target.value)}
            className="input-field py-2 text-sm"
          >
            <option value="08:00 - 08:30">08:00 - 08:30</option>
            <option value="13:00 - 13:30">13:00 - 13:30</option>
            <option value="14:30 - 15:00">14:30 - 15:00</option>
            <option value="15:30 - 16:00">15:30 - 16:00</option>
          </select>
          <input
            type="text"
            required
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            placeholder="Topic (e.g. Maths progress, attendance)"
            className="input-field py-2 text-sm"
          />
          <div className="sm:col-span-2 flex justify-end">
            <button
              type="submit"
              className="glow-interactive px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-extrabold cursor-pointer"
            >
              Submit Booking Request
            </button>
          </div>
        </form>
      )}

      {visibleBookings.length === 0 ? (
        <p className="text-xs text-slate-400 italic">No parent-teacher meeting bookings yet.</p>
      ) : (
        <div className="space-y-2">
          {visibleBookings.map((b) => (
            <div key={b.id} className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950/30 border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-extrabold text-slate-900 dark:text-white">{b.studentName}</span>
                  <span className="text-slate-500">with {b.teacherName}</span>
                  <span className={`px-2 py-0.5 rounded-full font-extrabold text-[10px] ${STATUS_STYLE[b.status]}`}>
                    {b.status}
                  </span>
                </div>
                <div className="text-slate-600 dark:text-slate-300">{b.topic}</div>
                <div className="text-slate-400 inline-flex items-center gap-1 font-mono">
                  <Clock className="w-3 h-3" /> {b.date} • {b.timeSlot}
                </div>
              </div>
              {isStaffManager && b.status === 'Requested' && (
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => updateStatus(b.id, 'Confirmed')}
                    className="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white font-bold inline-flex items-center gap-1 cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" /> Confirm
                  </button>
                  <button
                    type="button"
                    onClick={() => updateStatus(b.id, 'Declined')}
                    className="px-2.5 py-1.5 rounded-lg border border-rose-300 text-rose-700 font-bold inline-flex items-center gap-1 cursor-pointer"
                  >
                    <XCircle className="w-3.5 h-3.5" /> Decline
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
