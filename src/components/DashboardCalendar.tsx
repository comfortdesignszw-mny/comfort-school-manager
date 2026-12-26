import React, { useState, useEffect } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession } from '../db';
import type { AcademicTermConfig, CalendarEvent } from '../types';
import {
  ChevronLeft,
  ChevronRight,
  Plus,
  Calendar as CalendarIcon,
  Trash2,
  AlertCircle,
  CalendarPlus,
  X,
  Flag,
  Edit3,
  CheckCircle2,
} from 'lucide-react';
import Tooltip from './Tooltip';
import {
  getAcademicTerms,
  getZimPublicHolidays,
  saveAcademicTermsOnlineFirst,
  seedZimHolidaysToSchool,
  syncTermMarkersToCalendar,
} from '../utils/zimCalendar';

export default function DashboardCalendar() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const canEditAcademicCalendar =
    session?.role === 'PlatformOwner' ||
    session?.role === 'TenantAdmin' ||
    session?.role === 'HeadTeacher';

  const [currentYear, setCurrentYear] = useState(2026);
  const [currentMonth, setCurrentMonth] = useState(5); // June (0-indexed 5)
  const [isAddingEvent, setIsAddingEvent] = useState(false);
  const [selectedDayToCreate, setSelectedDayToCreate] = useState<number | null>(null);
  const [isSeeding, setIsSeeding] = useState(false);
  const [calendarNotice, setCalendarNotice] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);

  // New event modal fields
  const [newTitle, setNewTitle] = useState('');
  const [newType, setNewType] = useState<'exam' | 'event' | 'deadline' | 'holiday'>('exam');

  // Zimbabwe academic terms (custom editable by Admins/Head Teachers)
  const [terms, setTerms] = useState<AcademicTermConfig[]>(() => getAcademicTerms(activeSchoolId, 2026));
  const [editingTerms, setEditingTerms] = useState(false);
  const [termsDraft, setTermsDraft] = useState<AcademicTermConfig[]>(terms);
  const [syncingHolidays, setSyncingHolidays] = useState(false);

  useEffect(() => {
    const loaded = getAcademicTerms(activeSchoolId, currentYear);
    setTerms(loaded);
    setTermsDraft(loaded);
    const onSynced = (e: Event) => {
      const detail = (e as CustomEvent<{ entity?: string; schoolId?: string }>).detail;
      if (detail?.entity === 'academicTerms' && (!detail.schoolId || detail.schoolId === activeSchoolId)) {
        const refreshed = getAcademicTerms(activeSchoolId, currentYear);
        setTerms(refreshed);
        setTermsDraft(refreshed);
      }
    };
    window.addEventListener('comfort:synced-record-updated', onSynced);
    return () => window.removeEventListener('comfort:synced-record-updated', onSynced);
  }, [activeSchoolId, currentYear]);

  // Query database stores scoped by active school
  const notices = useLiveQuery(async () => {
    const all = await db.notices.toArray();
    return all.filter((n) => (n.schoolId || 'comfort-academy') === activeSchoolId);
  }, [activeSchoolId]) || [];
  const fees = useLiveQuery(async () => {
    const all = await db.fees.toArray();
    return all.filter((f) => (f.schoolId || 'comfort-academy') === activeSchoolId);
  }, [activeSchoolId]) || [];
  const customEvents = useLiveQuery(async () => {
    const all = await db.calendarEvents.toArray();
    return all.filter((e) => (e.schoolId || 'comfort-academy') === activeSchoolId);
  }, [activeSchoolId]) || [];

  // Helper arrays
  const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  // Navigate months
  const handlePrevMonth = () => {
    if (currentMonth === 0) {
      setCurrentMonth(11);
      setCurrentYear(prev => prev - 1);
    } else {
      setCurrentMonth(prev => prev - 1);
    }
  };

  const handleNextMonth = () => {
    if (currentMonth === 11) {
      setCurrentMonth(0);
      setCurrentYear(prev => prev + 1);
    } else {
      setCurrentMonth(prev => prev + 1);
    }
  };

  // Get days metrics
  const getDaysInMonth = (year: number, month: number) => new Date(year, month + 1, 0).getDate();
  const getFirstDayOffset = (year: number, month: number) => new Date(year, month, 1).getDay();

  const totalDays = getDaysInMonth(currentYear, currentMonth);
  const startOffset = getFirstDayOffset(currentYear, currentMonth);

  // Create grid arrays
  const calendarCells: (number | null)[] = [];
  for (let i = 0; i < startOffset; i++) {
    calendarCells.push(null);
  }
  for (let d = 1; d <= totalDays; d++) {
    calendarCells.push(d);
  }

  // Format YYYY-MM-DD helper to match dates with DB stores
  const formatDateString = (day: number) => {
    const mm = String(currentMonth + 1).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    return `${currentYear}-${mm}-${dd}`;
  };

  // Get active events for a specific day
  const getEventsForDay = (day: number) => {
    const formattedDate = formatDateString(day);
    const dayEvents: { id?: number; type: 'exam' | 'event' | 'deadline'; source: 'notice' | 'fee' | 'custom'; title: string; colorClass: string }[] = [];

    // 1. Noticeboard items (treated as events)
    notices.forEach(n => {
      if (n.date === formattedDate) {
        dayEvents.push({
          id: n.id,
          type: 'event',
          source: 'notice',
          title: `📢 Notice: ${n.title}`,
          colorClass: 'bg-cyan-550 border-cyan-300 text-cyan-700 dark:text-cyan-400'
        });
      }
    });

    // 2. Unpaid student fee deadlines (billing date as deadline key)
    fees.forEach(f => {
      // Show unpaid billing sessions as visual deadline pressure
      if (f.date === formattedDate && f.status === 'Unpaid') {
        dayEvents.push({
          id: f.id,
          type: 'deadline',
          source: 'fee',
          title: `💳 Fee Due: ${f.studentName} ($${f.amount})`,
          colorClass: 'bg-red-500 border-red-450 text-rose-700 dark:text-rose-400'
        });
      }
    });

    // 3. Persistent custom calendar events, exams & holidays
    customEvents.forEach(e => {
      if (e.date === formattedDate) {
        const isHoliday = e.type === 'holiday';
        dayEvents.push({
          id: e.id,
          type: e.type === 'holiday' ? 'event' : e.type,
          source: 'custom',
          title: isHoliday
            ? `🇿🇼 ${e.title}`
            : e.type === 'exam'
              ? `📝 Exam: ${e.title}`
              : `🌟 ${e.title}`,
          colorClass: isHoliday
            ? 'bg-rose-50 border-rose-300 text-rose-800 dark:bg-rose-950/40 dark:border-rose-700/50 dark:text-rose-300'
            : e.type === 'exam'
              ? 'bg-amber-500 border-amber-450 text-amber-700 dark:text-amber-400'
              : 'bg-indigo-500 border-indigo-400 text-indigo-700 dark:text-indigo-400'
        });
      }
    });

    // 4. Pre-seeded Zimbabwe public holidays (shown even before syncing to DB)
    const zimHolidays = getZimPublicHolidays(currentYear);
    zimHolidays.forEach((h) => {
      if (
        h.date === formattedDate &&
        !customEvents.some((e) => e.date === h.date && e.type === 'holiday')
      ) {
        dayEvents.push({
          type: 'event',
          source: 'custom',
          title: `🇿🇼 ${h.title}`,
          colorClass: 'bg-rose-50 border-rose-300 text-rose-800 dark:bg-rose-950/40 dark:border-rose-700/50 dark:text-rose-300',
        });
      }
    });

    return dayEvents;
  };

  const handleSyncZimHolidays = async () => {
    setSyncingHolidays(true);
    setCalendarNotice('');
    try {
      const added = await seedZimHolidaysToSchool(activeSchoolId, currentYear);
      setCalendarNotice(
        added > 0
          ? `Added ${added} Zimbabwe public holiday(s) for ${currentYear} to the school calendar.`
          : `All Zimbabwe public holidays for ${currentYear} are already on the calendar.`
      );
    } catch (err) {
      setCalendarNotice(err instanceof Error ? err.message : 'Could not sync public holidays.');
    } finally {
      setSyncingHolidays(false);
    }
  };

  const handleSaveTerms = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await saveAcademicTermsOnlineFirst(activeSchoolId, currentYear, termsDraft);
    if (res.status === 'error') {
      setCalendarNotice(res.error || `Could not save ${currentYear} terms to D1.`);
      return;
    }
    setTerms(termsDraft);
    setEditingTerms(false);
    await syncTermMarkersToCalendar(activeSchoolId, termsDraft);
    setCalendarNotice(
      res.status === 'pending'
        ? `Pending offline sync: ${currentYear} Term 1–3 dates saved locally.`
        : `Saved ${currentYear} Term 1–3 opening & closing dates to D1.`
    );
  };

  // Quick Seed scheduler data defaults
  const handleSeedSchedules = async () => {
    setIsSeeding(true);
    try {
      const targetMonthStr = String(currentMonth + 1).padStart(2, '0');
      const seedData: CalendarEvent[] = [
        { schoolId: activeSchoolId, title: 'Mathematics Midterm Theory Paper 1', date: `${currentYear}-${targetMonthStr}-08`, type: 'exam' },
        { schoolId: activeSchoolId, title: 'Secondary English Essay Writing Assessment', date: `${currentYear}-${targetMonthStr}-15`, type: 'exam' },
        { schoolId: activeSchoolId, title: 'Primary Science Lab Practical Demonstration', date: `${currentYear}-${targetMonthStr}-18`, type: 'exam' },
        { schoolId: activeSchoolId, title: 'Comfort Designs School Open House Day Assembly', date: `${currentYear}-${targetMonthStr}-24`, type: 'event' },
        { schoolId: activeSchoolId, title: 'Annual General Assembly meeting with Guardians', date: `${currentYear}-${targetMonthStr}-28`, type: 'event' },
      ];

      for (const item of seedData) {
        // avoid duplicating seed records within the same school
        const exists = await db.calendarEvents
          .where('title')
          .equals(item.title)
          .and((e) => e.date === item.date && (e.schoolId || 'comfort-academy') === activeSchoolId)
          .first();
        if (!exists) {
          await db.calendarEvents.add(item);
        }
      }
    } catch (err) {
      console.error(err);
    } finally {
      setIsSeeding(false);
    }
  };

  // Add custom event handle
  const handleCreateEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDayToCreate || !newTitle.trim()) return;

    try {
      const eventDate = formatDateString(selectedDayToCreate);
      await db.calendarEvents.add({
        schoolId: activeSchoolId,
        title: newTitle.trim(),
        date: eventDate,
        type: newType
      });

      setNewTitle('');
      setIsAddingEvent(false);
      setSelectedDayToCreate(null);
    } catch (err) {
      console.error(err);
    }
  };

  const handleDeleteEvent = async (id: number, type: 'custom' | 'fee' | 'notice') => {
    if (type !== 'custom') {
      setCalendarNotice('Noticeboard topics and Billing ledgers must be updated inside their respective sections.');
      return;
    }
    if (confirmDeleteId === id) {
      await db.calendarEvents.delete(id);
      setConfirmDeleteId(null);
    } else {
      setConfirmDeleteId(id);
    }
  };

  // Gather aggregate monthly calendar agenda summary
  const getMonthlyAggregateAgenda = () => {
    const agenda: { id?: number; dateStr: string; dayNum: number; title: string; origin: 'custom' | 'fee' | 'notice' }[] = [];
    for (let d = 1; d <= totalDays; d++) {
      const items = getEventsForDay(d);
      items.forEach(it => {
        agenda.push({
          id: it.id,
          dateStr: formatDateString(d),
          dayNum: d,
          title: it.title,
          origin: it.source
        });
      });
    }
    return agenda.sort((a,b) => a.dayNum - b.dayNum);
  };

  const monthlyAgenda = getMonthlyAggregateAgenda();

  return (
    <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-950/20 rounded-xl p-5 shadow-xs flex flex-col xl:flex-row gap-6">
      
      {/* LEFT PORTION: FULL CALENDAR INTERACTIVE GRID */}
      <div className="flex-1">
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 mb-5">
          <div className="flex items-center gap-2">
            <div className="p-2 rounded-lg bg-primary/10 text-primary dark:text-cyan-400">
              <CalendarIcon className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-extrabold text-gray-950 dark:text-white text-base">Continuous Assessment Scheduler</h3>
              <p className="text-xs text-gray-400 mt-0.5 font-medium uppercase tracking-wider">
                Interactive monthly exam logs &amp; fee collection goals
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1.5 p-1 bg-slate-50 dark:bg-slate-950 border dark:border-cyan-950/30 rounded-lg">
              <button
                type="button"
                onClick={handlePrevMonth}
                className="p-1.5 hover:bg-white dark:hover:bg-slate-900 rounded-md text-gray-500 hover:text-gray-950 dark:hover:text-cyan-300 transition-colors cursor-pointer"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <span className="text-xs font-black text-gray-950 dark:text-white px-2.5 font-mono">
                {monthNames[currentMonth]} {currentYear}
              </span>
              <button
                type="button"
                onClick={handleNextMonth}
                className="p-1.5 hover:bg-white dark:hover:bg-slate-900 rounded-md text-gray-500 hover:text-gray-950 dark:hover:text-cyan-300 transition-colors cursor-pointer"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>

            <button
              type="button"
              disabled={syncingHolidays}
              onClick={() => void handleSyncZimHolidays()}
              className="glow-interactive px-3 py-1.5 bg-rose-50 hover:bg-rose-100 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300 text-xs font-bold rounded-lg border border-rose-200 dark:border-rose-700/40 cursor-pointer flex items-center gap-1.5"
              title="Seed official Zimbabwe public holidays into the school calendar"
            >
              <Flag className="w-3.5 h-3.5" />
              {syncingHolidays ? 'Syncing...' : 'Sync Zim Holidays'}
            </button>

            {canEditAcademicCalendar && (
              <button
                type="button"
                onClick={() => {
                  setTermsDraft(terms);
                  setEditingTerms(true);
                }}
                className="glow-interactive px-3 py-1.5 bg-blue-50 hover:bg-blue-100 dark:bg-blue-950/30 text-primary dark:text-blue-300 text-xs font-bold rounded-lg border border-blue-200 dark:border-blue-700/40 cursor-pointer flex items-center gap-1.5"
              >
                <Edit3 className="w-3.5 h-3.5" />
                Edit Term Dates
              </button>
            )}

            {monthlyAgenda.length === 0 && (
              <button
                disabled={isSeeding}
                onClick={handleSeedSchedules}
                className="px-3 py-1.5 bg-primary/15 hover:bg-primary/20 text-primary text-[10px] font-bold uppercase rounded border border-primary/25 cursor-pointer flex items-center gap-1 transition-all"
                title="Populate current month with standard scheduled curriculum"
              >
                <CalendarPlus className="w-3.5 h-3.5" />
                {isSeeding ? 'Loading...' : 'Add Sample Dates'}
              </button>
            )}
          </div>
        </div>

        {/* ZIMBABWE ACADEMIC YEAR TERMS BAR */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 mb-4">
          {terms.map((t) => (
            <div
              key={t.id}
              className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 flex flex-col gap-0.5"
            >
              <span className="text-xs font-extrabold uppercase tracking-wider text-primary dark:text-blue-300">
                {t.name} ({t.academicYear})
              </span>
              <span className="text-sm font-bold text-[#111111] dark:text-white">
                {t.openingDate} → {t.closingDate}
              </span>
            </div>
          ))}
        </div>

        {/* CALENDAR WEEK COLS HEADERS */}
        <div className="grid grid-cols-7 gap-1 bg-slate-50 dark:bg-slate-950 p-1 rounded-t-lg border border-b-0 dark:border-cyan-950/20 text-center">
          {dayNames.map(dName => (
            <span key={dName} className="py-2 text-[10px] uppercase font-black tracking-widest text-gray-400">
              {dName}
            </span>
          ))}
        </div>

        {/* ACTIVE DAYS GRID OF CURRENT MONTH */}
        <div className="grid grid-cols-7 gap-1 border dark:border-cyan-950/20 p-1 rounded-b-lg min-h-[300px]">
          {calendarCells.map((day, cellIdx) => {
            if (day === null) {
              return (
                <div key={`empty-${cellIdx}`} className="bg-slate-50/25 dark:bg-slate-950/10 border border-transparent"></div>
              );
            }

            const dayEventsStr = getEventsForDay(day);
            const todayDate = new Date();
            const isToday =
              day === todayDate.getDate() &&
              currentMonth === todayDate.getMonth() &&
              currentYear === todayDate.getFullYear();

            return (
              <div
                key={`day-${day}`}
                onClick={() => {
                  setSelectedDayToCreate(day);
                  setIsAddingEvent(true);
                }}
                className={`group min-h-[54px] p-1.5 border hover:border-primary/45 rounded-lg transition-all relative flex flex-col justify-between scroll-smooth cursor-pointer bg-slate-55/20 ${
                  isToday 
                    ? 'border-primary ring-2 ring-primary/15 bg-primary/[0.04]' 
                    : 'border-gray-100 dark:border-cyan-950/20 hover:bg-slate-50/65 dark:hover:bg-slate-950/30'
                }`}
              >
                {/* Day Header */}
                <div className="flex justify-between items-center text-[10px] font-bold">
                  <span className={`w-5 h-5 rounded-full flex items-center justify-center ${
                    isToday ? 'bg-primary text-white font-extrabold shadow-sm' : 'text-gray-500 group-hover:text-gray-900 dark:group-hover:text-white'
                  }`}>
                    {day}
                  </span>
                  <Tooltip content="Schedule an exam or custom curricular event">
                    <span className="opacity-0 group-hover:opacity-100 p-0.5 text-gray-400 dark:text-cyan-400 rounded-md hover:bg-slate-100 dark:hover:bg-slate-900 transition-opacity">
                      <Plus className="w-3 h-3" />
                    </span>
                  </Tooltip>
                </div>

                {/* Day Events Dots/Mini badges */}
                <div className="space-y-0.5 mt-1 pointer-events-none select-none">
                  {dayEventsStr.slice(0, 2).map((item, idX) => (
                    <div 
                      key={idX} 
                      className={`text-[9px] font-bold truncate leading-tight border rounded px-1 max-w-full block ${item.colorClass || 'bg-slate-50/50 dark:bg-slate-950/40'}`}
                      title={item.title}
                    >
                      {item.title}
                    </div>
                  ))}
                  {dayEventsStr.length > 2 && (
                    <div className="text-[7px] font-bold text-gray-400 uppercase tracking-widest text-center">
                      + {dayEventsStr.length - 2} more
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* RIGHT PORTION: SELECTED MONTH CURRICRICULAR AGENDA LIST */}
      <div className="w-full xl:w-80 bg-slate-50/45 dark:bg-slate-950/15 border dark:border-cyan-950/15 p-4 rounded-xl flex flex-col justify-between h-auto xl:h-[370px]">
        <div>
          <h4 className="text-xs font-black text-gray-950 dark:text-white uppercase tracking-widest border-b dark:border-cyan-900/10 pb-2 mb-3">
            Monthly Agenda Calendar ({monthlyAgenda.length})
          </h4>

          <div className="overflow-y-auto space-y-2 h-[230px] pr-1">
            {monthlyAgenda.length === 0 ? (
              <div className="text-center py-10">
                <AlertCircle className="w-8 h-8 text-slate-400 mx-auto opacity-55 mb-2" />
                <p className="text-xs text-gray-400 italic">No exams or events mapped for this month directory yet.</p>
                <p className="text-[10px] text-gray-400 mt-2 max-w-[200px] mx-auto">
                  Click on school calendar days to schedule upcoming evaluations or seed curricular defaults.
                </p>
              </div>
            ) : (
              monthlyAgenda.map((item, index) => {
                const isCustom = item.origin === 'custom';
                return (
                  <div 
                    key={index} 
                    className="p-2.5 bg-white dark:bg-slate-900 border dark:border-cyan-950/10 rounded-lg flex items-center justify-between gap-3 text-[11px]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="font-extrabold text-primary shrink-0">
                          Day {item.dayNum}
                        </span>
                        <div className="w-1.5 h-1.5 rounded-full bg-slate-300"></div>
                        <span className="text-[9px] text-gray-400 uppercase font-bold font-mono">
                          {item.origin}
                        </span>
                      </div>
                      <p className="font-bold text-gray-750 dark:text-gray-100 truncate mt-1">
                        {item.title}
                      </p>
                    </div>

                    {isCustom && item.id && (
                      confirmDeleteId === item.id ? (
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleDeleteEvent(item.id!, 'custom')}
                            className="px-1.5 py-0.5 bg-red-600 text-white rounded text-[10px] font-bold cursor-pointer"
                          >
                            Delete
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="px-1.5 py-0.5 bg-slate-200 dark:bg-slate-800 text-gray-700 dark:text-slate-300 rounded text-[10px] cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <Tooltip content="Remove custom evaluation date">
                          <button
                            type="button"
                            onClick={() => handleDeleteEvent(item.id!, 'custom')}
                            className="p-1 hover:bg-rose-500/10 text-gray-400 hover:text-red-500 rounded cursor-pointer transition-colors"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </Tooltip>
                      )
                    )}
                  </div>
                );
              })
            )}
          </div>
          {calendarNotice && (
            <p className="text-[10px] text-amber-600 dark:text-amber-400 mt-2">{calendarNotice}</p>
          )}
        </div>

        <div className="text-[9px] text-gray-400 dark:text-cyan-200/25 italic border-t dark:border-cyan-900/10 pt-2 text-center">
          Assess dates mapped visually from notices, unfulfilled invoice rosters, and manually scheduled exams.
        </div>
      </div>

      {/* RENDER MODAL TO CREATE EVENTS */}
      {isAddingEvent && selectedDayToCreate && (
        <div className="fixed inset-0 bg-black/50 z-[110] flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border dark:border-cyan-900/40 rounded-xl shadow-xl w-full max-w-sm overflow-hidden">
            <div className="flex justify-between items-center p-4 border-b border-gray-200 dark:border-cyan-900/10 bg-gray-50/50 dark:bg-slate-950/20">
              <h4 className="font-bold text-gray-950 dark:text-white">
                Schedule Event: {monthNames[currentMonth]} {selectedDayToCreate}, {currentYear}
              </h4>
              <button 
                onClick={() => {
                  setIsAddingEvent(false);
                  setSelectedDayToCreate(null);
                }} 
                className="text-gray-400 hover:text-gray-600 dark:hover:text-cyan-400 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateEvent} className="p-4 space-y-4">
              <div>
                <label className="block text-[11px] font-bold text-gray-450 uppercase tracking-wider mb-1.5">Event or Exam Name</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Physics Final Exam, Class Sports Day"
                  value={newTitle}
                  onChange={e => setNewTitle(e.target.value)}
                  className="w-full rounded-lg border border-gray-250 dark:border-cyan-950/20 bg-slate-50 dark:bg-slate-950/25 p-2 text-xs text-gray-950 dark:text-white focus:ring-1 focus:ring-primary focus:outline-none placeholder-gray-400"
                />
              </div>

              <div>
                <label className="block text-[11px] font-bold text-gray-450 uppercase tracking-wider mb-1.5">Scheduling Category</label>
                <select
                  value={newType}
                  onChange={e => setNewType(e.target.value as any)}
                  className="w-full rounded-lg border border-gray-250 dark:border-cyan-950/20 bg-slate-55/15 p-2 text-xs text-gray-950 dark:text-white focus:ring-1 focus:ring-primary"
                >
                  <option value="exam">📖 Exam / Academic Test</option>
                  <option value="event">🌟 Special Event / Assembly</option>
                  <option value="deadline">📅 General School Deadline</option>
                  <option value="holiday">🇿🇼 Public / School Holiday</option>
                </select>
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-gray-200 dark:border-cyan-900/10">
                <button
                  type="button"
                  onClick={() => {
                    setIsAddingEvent(false);
                    setSelectedDayToCreate(null);
                  }}
                  className="px-3.5 py-1.5 border border-gray-300 dark:border-cyan-900/40 rounded-lg text-xs hover:bg-slate-50 dark:hover:bg-slate-800 text-gray-700 dark:text-slate-200 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-3.5 py-1.5 bg-primary text-white font-semibold rounded-lg text-xs hover:bg-primary/95 transition-colors cursor-pointer"
                >
                  Confirm Event
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ADMIN MODAL: EDIT ZIMBABWE TERM OPENING & CLOSING DATES */}
      {editingTerms && (
        <div className="fixed inset-0 bg-black/55 z-[115] flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden">
            <div className="flex items-center justify-between p-4 border-b border-slate-200 dark:border-slate-800">
              <h4 className="text-lg font-black text-[#111111] dark:text-white">
                Edit {currentYear} Zimbabwe Term Dates
              </h4>
              <button
                type="button"
                onClick={() => setEditingTerms(false)}
                className="p-1 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                aria-label="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={(e) => void handleSaveTerms(e)} className="p-5 space-y-4">
              {termsDraft.map((t, idx) => (
                <div key={t.id} className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2.5">
                  <p className="text-base font-extrabold text-primary dark:text-blue-300">{t.name}</p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label className="text-xs font-bold text-slate-600 dark:text-slate-400 space-y-1">
                      <span>Opening Date</span>
                      <input
                        type="date"
                        required
                        value={t.openingDate}
                        onChange={(e) =>
                          setTermsDraft((prev) =>
                            prev.map((item, i) => (i === idx ? { ...item, openingDate: e.target.value } : item))
                          )
                        }
                        className="input-field py-2 text-sm"
                      />
                    </label>
                    <label className="text-xs font-bold text-slate-600 dark:text-slate-400 space-y-1">
                      <span>Closing Date</span>
                      <input
                        type="date"
                        required
                        value={t.closingDate}
                        onChange={(e) =>
                          setTermsDraft((prev) =>
                            prev.map((item, i) => (i === idx ? { ...item, closingDate: e.target.value } : item))
                          )
                        }
                        className="input-field py-2 text-sm"
                      />
                    </label>
                  </div>
                </div>
              ))}
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingTerms(false)}
                  className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-sm font-bold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="glow-interactive inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary text-white text-sm font-bold cursor-pointer"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  Save Term Dates
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
