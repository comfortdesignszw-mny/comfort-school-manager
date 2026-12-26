import { getCurrentSession } from '../db';
import { apiFetch, ensureCloudSession } from './apiClient';
import { enqueueSyncAction } from './syncService';

export type SyncedLocalEntity =
  | 'feeDiscountSettings'
  | 'parentTeacherBookings'
  | 'academicTerms'
  | 'governanceRecords'
  | 'onboardingState';

export const SYNCED_LOCAL_ENTITIES = new Set<string>([
  'feeDiscountSettings',
  'parentTeacherBookings',
  'academicTerms',
  'governanceRecords',
  'onboardingState',
]);

/**
 * Persist a school- or user-scoped setting/record directly to Cloudflare D1 first
 * (via /api/sync/outbox into cloud_sync_records), falling back to the persistent
 * IndexedDB outbox when offline. Returns whether D1 confirmed the write immediately.
 */
export async function saveSyncedLocalRecord(
  entity: SyncedLocalEntity,
  recordId: string,
  data: Record<string, unknown>,
  schoolId?: string
): Promise<{ status: 'saved' | 'pending' | 'error'; error?: string }> {
  const session = getCurrentSession();
  const resolvedSchoolId = schoolId || session?.schoolId || 'comfort-academy';
  const uuid =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const deviceTime = new Date().toISOString();

  const onlineReady = typeof navigator === 'undefined' ? true : navigator.onLine;
  if (onlineReady && (await ensureCloudSession())) {
    const res = await apiFetch<{
      ok?: boolean;
      results?: Array<{ status: string; error?: string }>;
      error?: string;
    }>('/api/sync/outbox', {
      method: 'POST',
      body: {
        schoolId: resolvedSchoolId,
        items: [
          {
            uuid,
            action: entity,
            entity,
            recordId,
            operation: 'upsert',
            deviceTime,
            data: { ...data, schoolId: resolvedSchoolId },
          },
        ],
      },
      timeoutMs: 10000,
    });

    if (res.ok && res.data?.results?.[0]?.status === 'Synced') {
      return { status: 'saved' };
    }
    if (!res.offline) {
      const serverErr = res.data?.results?.[0]?.error || res.error || `Failed to save ${entity} (${res.status}).`;
      return { status: 'error', error: serverErr };
    }
  }

  // Offline fallback: queue in persistent outbox for reconnect sync
  await enqueueSyncAction('record_mutation', { ...data, schoolId: resolvedSchoolId }, resolvedSchoolId, {
    entity,
    recordId,
    operation: 'upsert',
  });
  return { status: 'pending' };
}

/**
 * Hydrate a synced local-only record received from D1 `/api/changes` into its localStorage cache
 * and broadcast a window event so mounted components update immediately.
 */
export function hydrateSyncedLocalRecord(
  entity: string,
  recordId: string,
  data: Record<string, unknown> | null,
  schoolId: string
): boolean {
  if (!data || typeof window === 'undefined') return false;
  try {
    if (entity === 'feeDiscountSettings') {
      const sid = String(data.schoolId || recordId || schoolId);
      const settingsPayload = data.settings ?? data;
      localStorage.setItem(`fee_discount_settings_${sid}`, JSON.stringify(settingsPayload));
      window.dispatchEvent(new CustomEvent('comfort:synced-record-updated', { detail: { entity, recordId: sid } }));
      return true;
    }
    if (entity === 'parentTeacherBookings') {
      const sid = String(data.schoolId || schoolId);
      const key = `pt_bookings_${sid}`;
      const existingRaw = localStorage.getItem(key);
      const list = existingRaw ? (JSON.parse(existingRaw) as Array<Record<string, unknown>>) : [];
      const bookingId = String(data.id || recordId);
      const next = [data, ...list.filter((b) => String(b.id) !== bookingId)];
      localStorage.setItem(key, JSON.stringify(next));
      window.dispatchEvent(new CustomEvent('comfort:synced-record-updated', { detail: { entity, recordId: bookingId, schoolId: sid } }));
      return true;
    }
    if (entity === 'academicTerms') {
      const sid = String(data.schoolId || schoolId);
      const year = String(data.year || new Date().getFullYear());
      const terms = data.terms ?? data;
      localStorage.setItem(`zim_academic_terms_${sid}_${year}`, JSON.stringify(terms));
      window.dispatchEvent(new CustomEvent('comfort:synced-record-updated', { detail: { entity, recordId, schoolId: sid } }));
      return true;
    }
    if (entity === 'governanceRecords') {
      const sid = String(data.schoolId || recordId || schoolId);
      if (data.checklist) {
        localStorage.setItem(`cdpa_checklist_${sid}`, JSON.stringify(data.checklist));
      }
      if (data.consents) {
        localStorage.setItem(`consent_register_${sid}`, JSON.stringify(data.consents));
      }
      if (data.retention) {
        localStorage.setItem(`retention_rules_${sid}`, JSON.stringify(data.retention));
      }
      window.dispatchEvent(new CustomEvent('comfort:synced-record-updated', { detail: { entity, recordId: sid } }));
      return true;
    }
    if (entity === 'onboardingState') {
      const sid = String(data.schoolId || schoolId);
      const uid = String(data.userId || recordId);
      if (data.state !== undefined) {
        localStorage.setItem(`onboarding_checked_${sid}_${uid}`, JSON.stringify(data.state));
        window.dispatchEvent(new CustomEvent('comfort:synced-record-updated', { detail: { entity, recordId: uid, schoolId: sid } }));
        return true;
      }
    }
  } catch {
    // ignore storage quota errors
  }
  return false;
}
