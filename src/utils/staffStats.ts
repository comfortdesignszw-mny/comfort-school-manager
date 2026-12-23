import type { Staff, UserAccount, UserRole } from '../types';

export const NON_STAFF_ROLES = new Set<string>(['Student', 'Parent']);

export function isStaffRole(role?: string | null): boolean {
  if (!role) return false;
  return !NON_STAFF_ROLES.has(role);
}

export function mapUserRoleToStaffTitle(role?: UserRole | string | null): string {
  switch (role) {
    case 'Teacher':
      return 'Teacher';
    case 'Bursar':
      return 'Bursar';
    case 'HeadTeacher':
      return 'Principal';
    case 'TenantAdmin':
    case 'PlatformOwner':
      return 'Administrator';
    case 'Admissions':
      return 'Support Staff';
    default:
      return 'Other';
  }
}

export function normalizeStaffText(raw?: unknown): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function normalizeStaffCompact(raw?: unknown): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Determine whether two staff records represent the same person within a school.
 * Matches by numeric id, linked userId, normalized username, normalized email, or
 * exact normalized fullName (as long as they don't carry conflicting userIds).
 */
export function areSameStaff(a: Partial<Staff>, b: Partial<Staff>): boolean {
  const schoolA = normalizeStaffText(a.schoolId || 'comfort-academy');
  const schoolB = normalizeStaffText(b.schoolId || 'comfort-academy');
  if (schoolA && schoolB && schoolA !== schoolB) return false;

  if (a.id !== undefined && b.id !== undefined && a.id === b.id) return true;

  const uidA = String(a.userId || '').trim();
  const uidB = String(b.userId || '').trim();
  if (uidA && uidB) return uidA === uidB;

  const userA = normalizeStaffCompact(a.username);
  const userB = normalizeStaffCompact(b.username);
  if (userA && userB && userA === userB) return true;

  const emailA = normalizeStaffText(a.email);
  const emailB = normalizeStaffText(b.email);
  if (emailA && emailB && emailA === emailB) return true;

  const nameA = normalizeStaffText(a.fullName);
  const nameB = normalizeStaffText(b.fullName);
  if (nameA && nameB && nameA === nameB) return true;

  return false;
}

function mergeStaffRecords(primary: Staff, secondary: Staff): Staff {
  const keepPrimary =
    (primary.userId ? 2 : 0) +
    (primary.username ? 1 : 0) +
    (primary.contact ? 1 : 0) +
    (primary.email ? 1 : 0) >=
    (secondary.userId ? 2 : 0) +
      (secondary.username ? 1 : 0) +
      (secondary.contact ? 1 : 0) +
      (secondary.email ? 1 : 0);
  const base = keepPrimary ? primary : secondary;
  const other = keepPrimary ? secondary : primary;
  return {
    ...other,
    ...base,
    id: base.id ?? other.id,
    schoolId: base.schoolId || other.schoolId,
    userId: base.userId || other.userId,
    username: base.username || other.username,
    fullName: base.fullName || other.fullName,
    title: base.title && base.title !== 'Other' ? base.title : other.title || base.title || 'Teacher',
    contact: base.contact || other.contact,
    email: base.email || other.email,
    status: base.status || other.status || 'Active',
  };
}

export function dedupeStaff(staffList: Staff[]): Staff[] {
  const result: Staff[] = [];
  for (const member of staffList) {
    const idx = result.findIndex((existing) => areSameStaff(existing, member));
    if (idx === -1) {
      result.push(member);
    } else {
      result[idx] = mergeStaffRecords(result[idx], member);
    }
  }
  return result;
}

/**
 * Compute the true deduplicated count of staff in a school:
 * all unique records in db.staff PLUS any staff-role user accounts
 * (Teacher, Bursar, HeadTeacher, TenantAdmin, Admissions, etc.)
 * that have not yet been linked to a staff record.
 */
export function countUnifiedStaff(
  staffList: Staff[],
  allUsers: Array<Pick<UserAccount, 'id' | 'schoolId' | 'username' | 'fullName' | 'email' | 'role'>>
): number {
  const uniqueStaff = dedupeStaff(staffList);
  let extra = 0;

  for (const u of allUsers) {
    if (!isStaffRole(u.role)) continue;
    // Exclude PlatformOwner from local school staff count unless they already have a staff record
    if (u.role === 'PlatformOwner') continue;
    const uSchool = normalizeStaffText(u.schoolId || 'comfort-academy');
    const uName = normalizeStaffText(u.fullName);
    const uUser = normalizeStaffCompact(u.username);
    const uEmail = normalizeStaffText(u.email);

    const matched = uniqueStaff.some((s) => {
      const sSchool = normalizeStaffText(s.schoolId || 'comfort-academy');
      if (sSchool && uSchool && sSchool !== uSchool) return false;
      if (s.userId && s.userId === u.id) return true;
      if (uUser && normalizeStaffCompact(s.username) === uUser) return true;
      if (uEmail && normalizeStaffText(s.email) === uEmail) return true;
      if (uName && normalizeStaffText(s.fullName) === uName) return true;
      return false;
    });

    if (!matched) extra += 1;
  }

  return uniqueStaff.length + extra;
}
