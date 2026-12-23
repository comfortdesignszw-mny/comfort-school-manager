import type { Student, UserAccount } from '../types';

export function normalizeIdentityText(value?: string | null): string {
  return (value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function normalizeCompactIdentity(value?: string | null): string {
  return (value || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Determine whether two student records represent the exact same real-world student
 * (for example, an enrolled record later matched or duplicated when the student logged in).
 */
export function areSameStudent(a: Student, b: Student): boolean {
  if (a.id !== undefined && b.id !== undefined && a.id === b.id) return true;
  if (a.userId && b.userId && a.userId === b.userId) return true;

  const ua = normalizeCompactIdentity(a.username);
  const ub = normalizeCompactIdentity(b.username);
  if (ua && ub && ua === ub) return true;

  const na = normalizeCompactIdentity(a.nationalId);
  const nb = normalizeCompactIdentity(b.nationalId);
  if (na && nb && na === nb) return true;
  if (na && ub && na === ub) return true;
  if (nb && ua && nb === ua) return true;

  const fa = normalizeIdentityText(a.fullName);
  const fb = normalizeIdentityText(b.fullName);
  if (fa && fb && fa === fb) {
    // Only merge by identical name when school matches and they don't have conflicting distinct userIds
    const sameSchool =
      !a.schoolId ||
      !b.schoolId ||
      a.schoolId.trim().toLowerCase() === b.schoolId.trim().toLowerCase();
    const conflictingUsers = Boolean(a.userId && b.userId && a.userId !== b.userId);
    if (sameSchool && !conflictingUsers) return true;
  }

  return false;
}

/**
 * Merge two duplicate records representing the same student, keeping the richest data.
 */
function mergeStudentRecords(primary: Student, secondary: Student): Student {
  const pickRicher = (a: Student, b: Student): Student => {
    const score = (s: Student) =>
      (s.schoolData?.classId ? 4 : 0) +
      (s.schoolData?.marks ? Object.keys(s.schoolData.marks).length * 2 : 0) +
      (s.guardianData?.length ? 2 : 0) +
      (s.profilePhoto ? 1 : 0) +
      (s.userId ? 1 : 0);
    return score(a) >= score(b) ? a : b;
  };

  const base = pickRicher(primary, secondary);
  const other = base === primary ? secondary : primary;

  return {
    ...other,
    ...base,
    id: base.id ?? other.id,
    schoolId: base.schoolId || other.schoolId,
    userId: base.userId || other.userId,
    username: base.username || other.username,
    nationalId: base.nationalId || other.nationalId,
    profilePhoto: base.profilePhoto || other.profilePhoto,
    guardianData: base.guardianData?.length ? base.guardianData : other.guardianData || [],
    schoolData: {
      ...(other.schoolData || {}),
      ...(base.schoolData || {}),
      classId: base.schoolData?.classId ?? other.schoolData?.classId,
      assignedSubjects:
        base.schoolData?.assignedSubjects?.length
          ? base.schoolData.assignedSubjects
          : other.schoolData?.assignedSubjects,
      marks: {
        ...(other.schoolData?.marks || {}),
        ...(base.schoolData?.marks || {}),
      },
    },
    updatedAt:
      base.updatedAt && other.updatedAt
        ? base.updatedAt >= other.updatedAt
          ? base.updatedAt
          : other.updatedAt
        : base.updatedAt || other.updatedAt,
  };
}

/**
 * Return the deduplicated list of unique real students for a school (or all schools if omitted).
 * Guarantees that an enrolled student who is also given login credentials and signs in is NEVER counted twice.
 */
export function dedupeStudents(students: Student[]): Student[] {
  const unique: Student[] = [];
  for (const candidate of students) {
    const existingIdx = unique.findIndex((item) => areSameStudent(item, candidate));
    if (existingIdx >= 0) {
      unique[existingIdx] = mergeStudentRecords(unique[existingIdx], candidate);
    } else {
      unique.push(candidate);
    }
  }
  return unique;
}

/**
 * Count total unique students combining enrolled student records AND any Student-role user accounts
 * that haven't been merged/synced to a student record yet — zero double counting.
 */
export function countUnifiedStudents(
  students: Student[],
  studentUsers: UserAccount[] = []
): number {
  const uniqueStudents = dedupeStudents(students);
  let extraUnlinkedUsers = 0;

  for (const user of studentUsers) {
    if (user.role !== 'Student') continue;
    const uCompact = normalizeCompactIdentity(user.username);
    const uName = normalizeIdentityText(user.fullName);
    const matched = uniqueStudents.some(
      (s) =>
        (s.id !== undefined && user.linkedStudentIds?.includes(s.id)) ||
        (s.userId && s.userId === user.id) ||
        (uCompact && normalizeCompactIdentity(s.username) === uCompact) ||
        (uCompact && normalizeCompactIdentity(s.nationalId) === uCompact) ||
        (uName && normalizeIdentityText(s.fullName) === uName)
    );
    if (!matched) extraUnlinkedUsers += 1;
  }

  return uniqueStudents.length + extraUnlinkedUsers;
}
