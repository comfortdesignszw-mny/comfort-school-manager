import { db } from '../db';
import type { AcademicTermConfig } from '../types';
import { saveSyncedLocalRecord } from '../services/localRecordSyncService';

export interface ZimHolidayDef {
  title: string;
  date: string; // YYYY-MM-DD
  observedNote?: string;
}

function getNthWeekdayOfMonth(year: number, monthIndex: number, weekday: number, nth: number): string {
  const first = new Date(Date.UTC(year, monthIndex, 1));
  const firstOffset = (weekday - first.getUTCDay() + 7) % 7;
  const day = 1 + firstOffset + (nth - 1) * 7;
  return `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Anonymous Gregorian Easter Sunday calculation (returns UTC Date).
 */
function getEasterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31) - 1;
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month, day));
}

function addDaysISO(base: Date, days: number): string {
  const d = new Date(base.getTime() + days * 86400000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Official Zimbabwe public holidays for any given calendar year.
 */
export function getZimPublicHolidays(year: number): ZimHolidayDef[] {
  const easter = getEasterSunday(year);
  const heroesDate = getNthWeekdayOfMonth(year, 7, 1, 2); // 2nd Monday in August
  const heroesDayNum = Number(heroesDate.split('-')[2]);
  const defenceForcesDate = `${year}-08-${String(heroesDayNum + 1).padStart(2, '0')}`;

  return [
    { title: "New Year's Day", date: `${year}-01-01` },
    { title: 'Robert Gabriel Mugabe National Youth Day', date: `${year}-02-21` },
    { title: 'Good Friday', date: addDaysISO(easter, -2) },
    { title: 'Easter Saturday', date: addDaysISO(easter, -1) },
    { title: 'Easter Monday', date: addDaysISO(easter, 1) },
    { title: 'Independence Day', date: `${year}-04-18` },
    { title: "Workers' Day", date: `${year}-05-01` },
    { title: 'Africa Day', date: `${year}-05-25` },
    { title: "Heroes' Day", date: heroesDate },
    { title: 'Defence Forces Day', date: defenceForcesDate },
    { title: 'Unity Day', date: `${year}-12-22` },
    { title: 'Christmas Day', date: `${year}-12-25` },
    { title: 'Boxing Day', date: `${year}-12-26` },
  ];
}

/**
 * Default Zimbabwe 3-term academic year (opening/closing dates editable by Admins).
 */
export function getDefaultZimTerms(year = 2026): AcademicTermConfig[] {
  if (year === 2026) {
    return [
      {
        id: 'term-1',
        name: 'Term 1',
        academicYear: 2026,
        openingDate: '2026-01-13',
        closingDate: '2026-04-02',
        notes: 'First term of the Zimbabwe academic year (editable by school Admin).',
      },
      {
        id: 'term-2',
        name: 'Term 2',
        academicYear: 2026,
        openingDate: '2026-05-05',
        closingDate: '2026-08-06',
        notes: 'Second term of the Zimbabwe academic year (editable by school Admin).',
      },
      {
        id: 'term-3',
        name: 'Term 3',
        academicYear: 2026,
        openingDate: '2026-09-08',
        closingDate: '2026-12-03',
        notes: 'Third term including national exams (editable by school Admin).',
      },
    ];
  }

  return [
    {
      id: 'term-1',
      name: 'Term 1',
      academicYear: year,
      openingDate: `${year}-01-12`,
      closingDate: `${year}-04-02`,
    },
    {
      id: 'term-2',
      name: 'Term 2',
      academicYear: year,
      openingDate: `${year}-05-05`,
      closingDate: `${year}-08-06`,
    },
    {
      id: 'term-3',
      name: 'Term 3',
      academicYear: year,
      openingDate: `${year}-09-08`,
      closingDate: `${year}-12-03`,
    },
  ];
}

function termStorageKey(schoolId: string, year: number): string {
  return `zim_academic_terms_${schoolId}_${year}`;
}

export function getAcademicTerms(schoolId: string, year = 2026): AcademicTermConfig[] {
  try {
    const raw = localStorage.getItem(termStorageKey(schoolId, year));
    if (raw) {
      const parsed = JSON.parse(raw) as AcademicTermConfig[];
      if (Array.isArray(parsed) && parsed.length === 3) {
        return parsed;
      }
    }
  } catch {
    // ignore storage errors
  }
  return getDefaultZimTerms(year);
}

export function saveAcademicTerms(schoolId: string, year: number, terms: AcademicTermConfig[]): void {
  try {
    localStorage.setItem(termStorageKey(schoolId, year), JSON.stringify(terms));
  } catch {
    // ignore storage errors
  }
  void saveSyncedLocalRecord('academicTerms', `${schoolId}:${year}`, { year, terms }, schoolId);
}

export async function saveAcademicTermsOnlineFirst(
  schoolId: string,
  year: number,
  terms: AcademicTermConfig[]
): Promise<{ status: 'saved' | 'pending' | 'error'; error?: string }> {
  const res = await saveSyncedLocalRecord('academicTerms', `${schoolId}:${year}`, { year, terms }, schoolId);
  if (res.status !== 'error') {
    try {
      localStorage.setItem(termStorageKey(schoolId, year), JSON.stringify(terms));
    } catch {
      // ignore storage errors
    }
  }
  return res;
}

export function getActiveTermForDate(dateStr: string, terms: AcademicTermConfig[]): AcademicTermConfig | null {
  return terms.find((t) => dateStr >= t.openingDate && dateStr <= t.closingDate) || null;
}

/**
 * Idempotently seeds official Zimbabwe public holidays for a school/year into db.calendarEvents.
 * Returns number of newly inserted holidays.
 */
export async function seedZimHolidaysToSchool(schoolId: string, year = 2026): Promise<number> {
  const holidays = getZimPublicHolidays(year);
  const existing = (await db.calendarEvents.toArray()).filter(
    (e) => (e.schoolId || 'comfort-academy') === schoolId && e.type === 'holiday'
  );
  const existingKeys = new Set(existing.map((e) => `${e.date}::${e.title.toLowerCase()}`));

  let added = 0;
  for (const h of holidays) {
    const key = `${h.date}::${h.title.toLowerCase()}`;
    if (existingKeys.has(key)) continue;
    await db.calendarEvents.add({
      schoolId,
      campusId: 'main',
      title: h.title,
      date: h.date,
      type: 'holiday',
      isPublicHoliday: true,
    });
    added++;
  }
  return added;
}

/**
 * Syncs term opening/closing markers as editable calendar events when an Admin saves terms.
 */
export async function syncTermMarkersToCalendar(schoolId: string, terms: AcademicTermConfig[]): Promise<void> {
  const existing = (await db.calendarEvents.toArray()).filter(
    (e) =>
      (e.schoolId || 'comfort-academy') === schoolId &&
      /^Term [123] (Opens|Closes) \(\d{4}\)$/i.test(e.title)
  );
  const year = terms[0]?.academicYear || 2026;
  const yearExisting = existing.filter((e) => e.title.includes(`(${year})`));
  for (const old of yearExisting) {
    if (old.id !== undefined) {
      await db.calendarEvents.delete(old.id);
    }
  }
  for (const t of terms) {
    await db.calendarEvents.add({
      schoolId,
      campusId: 'main',
      title: `${t.name} Opens (${t.academicYear})`,
      date: t.openingDate,
      type: 'event',
    });
    await db.calendarEvents.add({
      schoolId,
      campusId: 'main',
      title: `${t.name} Closes (${t.academicYear})`,
      date: t.closingDate,
      type: 'event',
    });
  }
}
