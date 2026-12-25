import type { Class, TimetableSlot } from '../types';

export interface TimeRange {
  startMin: number;
  endMin: number;
}

/**
 * Parses a time string like "08:00 - 09:00" or "08:00-08:45" into minutes since midnight.
 */
export function parseTimeRange(raw: string): TimeRange | null {
  const match = (raw || '').trim().match(/^(\d{1,2}):(\d{2})\s*[-–—to]+\s*(\d{1,2}):(\d{2})$/i);
  if (!match) return null;
  const sh = Number(match[1]);
  const sm = Number(match[2]);
  const eh = Number(match[3]);
  const em = Number(match[4]);
  if (
    !Number.isFinite(sh) ||
    !Number.isFinite(sm) ||
    !Number.isFinite(eh) ||
    !Number.isFinite(em) ||
    sh > 23 ||
    eh > 23 ||
    sm > 59 ||
    em > 59
  ) {
    return null;
  }
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  if (endMin <= startMin) return null;
  return { startMin, endMin };
}

export function timeSlotsOverlap(a: string, b: string): boolean {
  const ra = parseTimeRange(a);
  const rb = parseTimeRange(b);
  if (ra && rb) {
    return ra.startMin < rb.endMin && rb.startMin < ra.endMin;
  }
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function sanitizeHttpUrl(raw?: string): string | undefined {
  const trimmed = (raw || '').trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export interface TimetableClashResult {
  type: 'class' | 'teacher' | 'room';
  message: string;
}

/**
 * Checks a candidate timetable slot against:
 * 1) the current class's draft timetable (class, teacher, and room clashes)
 * 2) all other classes in the school (teacher and room clashes)
 */
export function detectTimetableClash(params: {
  candidate: TimetableSlot;
  draftSlots: TimetableSlot[];
  allClasses: Class[];
  editingClassId?: number;
  editingClassName?: string;
}): TimetableClashResult | null {
  const { candidate, draftSlots, allClasses, editingClassId, editingClassName } = params;
  const candDay = candidate.day.trim().toLowerCase();
  const candTeacher = (candidate.teacherName || '').trim().toLowerCase();
  const candRoom = (candidate.room || '').trim().toLowerCase();
  const selfName = editingClassName || 'This class';

  // 1) Draft slots inside the same class
  for (const existing of draftSlots) {
    if (existing.day.trim().toLowerCase() !== candDay) continue;
    if (!timeSlotsOverlap(candidate.time, existing.time)) continue;
    return {
      type: 'class',
      message: `Class clash: ${selfName} already has "${existing.subject}" on ${existing.day} (${existing.time}).`,
    };
  }

  // 2) Cross-class teacher & room clashes
  for (const cls of allClasses) {
    if (editingClassId !== undefined && cls.id === editingClassId) continue;
    const slots = cls.timetable || [];
    for (const existing of slots) {
      if (existing.day.trim().toLowerCase() !== candDay) continue;
      if (!timeSlotsOverlap(candidate.time, existing.time)) continue;

      const exTeacher = (existing.teacherName || '').trim().toLowerCase();
      if (candTeacher && exTeacher && candTeacher === exTeacher) {
        return {
          type: 'teacher',
          message: `Teacher clash: ${candidate.teacherName} is already teaching "${existing.subject}" in ${cls.name} on ${existing.day} (${existing.time}).`,
        };
      }

      const exRoom = (existing.room || '').trim().toLowerCase();
      if (candRoom && exRoom && candRoom === exRoom) {
        return {
          type: 'room',
          message: `Room clash: Room "${candidate.room}" is already booked for ${cls.name} ("${existing.subject}") on ${existing.day} (${existing.time}).`,
        };
      }
    }
  }

  return null;
}
