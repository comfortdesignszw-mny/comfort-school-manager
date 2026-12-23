/**
 * Privacy and Data Protection Utilities
 *
 * Ensures personal sensitive information (phone numbers, personal emails,
 * physical/residential addresses) is hidden from public and unauthorized view.
 */

import type { UserRole } from '../types';

const PRIVACY_ADMIN_ROLES = new Set<UserRole>([
  'PlatformOwner',
  'TenantAdmin',
  'HeadTeacher',
]);

/**
 * Returns true if the given role has authority to unmask sensitive personal information.
 */
export function canViewSensitivePersonalData(role?: UserRole | string | null): boolean {
  if (!role) return false;
  return PRIVACY_ADMIN_ROLES.has(role as UserRole);
}

/**
 * Masks a phone number to prevent public shoulder-surfing or scrapers,
 * while leaving just enough for administrative identification (e.g., +263 ••• ••67).
 */
export function maskPhone(phone?: string | null): string {
  if (!phone || !phone.trim()) return '';
  const trimmed = phone.trim();
  if (trimmed.length <= 4) return '••••';
  
  // If it starts with a country code like +263, preserve prefix and last 2 digits
  if (trimmed.startsWith('+')) {
    const prefix = trimmed.slice(0, 4); // e.g. +263
    const suffix = trimmed.slice(-2);
    return `${prefix} ••• ••${suffix}`;
  }

  // Local number e.g. 0771234567
  const prefix = trimmed.slice(0, 3);
  const suffix = trimmed.slice(-2);
  return `${prefix} ••• ••${suffix}`;
}

/**
 * Masks a personal email address (e.g., tmoyo@school.edu -> t•••••@school.edu).
 */
export function maskEmail(email?: string | null): string {
  if (!email || !email.trim()) return '';
  const trimmed = email.trim();
  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0) return '••••••••';

  const user = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);

  if (user.length <= 1) {
    return `•*@${domain}`;
  }
  if (user.length === 2) {
    return `${user[0]}•@${domain}`;
  }

  const maskedUser = `${user[0]}${'•'.repeat(Math.min(user.length - 1, 5))}`;
  return `${maskedUser}@${domain}`;
}

/**
 * Masks a physical / residential address to protect private residences from public view.
 */
export function maskAddress(address?: string | null): string {
  if (!address || !address.trim()) return '';
  const trimmed = address.trim();
  // If there's a city/town at the end after comma, keep the general locality
  const parts = trimmed.split(',');
  if (parts.length > 1) {
    const locality = parts[parts.length - 1].trim();
    return `••••••••••••, ${locality} (Protected)`;
  }
  return '•••••••••••• (Protected)';
}
