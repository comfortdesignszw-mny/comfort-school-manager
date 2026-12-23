import { db, getCurrentSession, getLowDataMode } from '../db';
import type { FileOutboxItem } from '../types';
import { canCallCloudApi, getOnlineToken, resolveApiUrl } from './apiClient';
import { compressImageFile, D1_MAX_FILE_BYTES } from '../utils/imageCompression';

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export interface UploadedFileRef {
  fileOutboxId: string;
  pendingFileId?: string;
  fileAssetId?: string;
  r2Key?: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  url?: string;
  pendingUpload: boolean;
}

/**
 * Compress images to WebP (or JPEG fallback), queue in IndexedDB (`db.fileOutbox`),
 * and immediately upload to Cloudflare D1 (`file_assets`) when online.
 */
export async function queueOrUploadFile(params: {
  file: File;
  entityType?: FileOutboxItem['entityType'];
  linkedEntity?: FileOutboxItem['entityType'];
  entityId?: string;
  linkedRecordId?: string;
  schoolId?: string;
}): Promise<UploadedFileRef> {
  const session = getCurrentSession();
  const schoolId = params.schoolId || session?.schoolId || 'comfort-academy';
  const userId = session?.userId || 'local';
  const resolvedEntityType = params.entityType || params.linkedEntity || 'paymentProof';
  const resolvedRecordId = params.entityId || params.linkedRecordId || 'pending';
  const id = `fob-${typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;

  // Compress images/photos to compact WebP (JPEG fallback) to save space in D1
  const preparedFile = params.file.type.startsWith('image/')
    ? await compressImageFile(params.file, {
        maxDimension: 1280,
        targetMaxBytes: 280 * 1024,
        initialQuality: 0.72,
      })
    : params.file;

  if (preparedFile.size > D1_MAX_FILE_BYTES) {
    throw new Error(
      `"${params.file.name}" is larger than 750 KB${params.file.type.startsWith('image/') ? ' even after compression' : ''}. Please choose a smaller file.`
    );
  }

  const item: FileOutboxItem = {
    id,
    schoolId,
    userId,
    entityType: resolvedEntityType,
    entityRecordId: resolvedRecordId,
    entityId: resolvedRecordId,
    fileName: preparedFile.name || 'attachment.bin',
    mimeType: preparedFile.type || 'application/octet-stream',
    sizeBytes: preparedFile.size,
    blob: preparedFile,
    status: 'Pending',
    attempts: 0,
    createdAt: new Date().toISOString(),
  };

  await db.fileOutbox.put(item);

  if (canCallCloudApi()) {
    const uploaded = await uploadSingleFileOutboxItem(item);
    if (uploaded) {
      return uploaded;
    }
  }

  return {
    fileOutboxId: id,
    pendingFileId: id,
    fileName: item.fileName,
    mimeType: item.mimeType,
    sizeBytes: item.sizeBytes,
    pendingUpload: true,
  };
}

export async function uploadSingleFileOutboxItem(
  item: FileOutboxItem
): Promise<UploadedFileRef | null> {
  if (!canCallCloudApi()) return null;
  try {
    const buffer = await item.blob.arrayBuffer();
    const base64 = arrayBufferToBase64(buffer);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    const token = getOnlineToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await fetch(resolveApiUrl(`/api/files/upload?schoolId=${encodeURIComponent(item.schoolId)}`), {
      method: 'POST',
      headers,
      credentials: 'include',
      cache: 'no-store',
      body: JSON.stringify({
        fileName: item.fileName,
        mimeType: item.mimeType,
        base64,
        entityType: item.entityType,
        entityId: item.entityId || item.entityRecordId,
      }),
    });

    if (!res.ok) {
      const errJson = (await res.json().catch(() => ({}))) as { error?: string };
      await db.fileOutbox.update(item.id, {
        status: res.status === 401 || res.status === 403 || res.status >= 500 || res.status === 413 ? 'Failed' : 'Pending',
        attempts: item.attempts + 1,
        lastError: errJson.error || `Upload failed (${res.status})`,
      });
      return null;
    }

    const data = (await res.json()) as {
      ok: boolean;
      id: string;
      r2Key: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      url: string;
    };

    await db.fileOutbox.update(item.id, {
      status: 'Synced',
      r2Key: data.r2Key,
      fileAssetId: data.id,
      syncedAt: new Date().toISOString(),
      lastError: undefined,
    });

    await patchDependentRecordsWithR2Key(item, data.r2Key, data.id);

    return {
      fileOutboxId: item.id,
      pendingFileId: undefined,
      fileAssetId: data.id,
      r2Key: data.r2Key,
      fileName: data.fileName,
      mimeType: data.mimeType,
      sizeBytes: data.sizeBytes,
      url: data.url,
      pendingUpload: false,
    };
  } catch (err) {
    await db.fileOutbox.update(item.id, {
      attempts: item.attempts + 1,
      lastError: err instanceof Error ? err.message : 'Network error uploading file.',
    });
    return null;
  }
}

async function patchDependentRecordsWithR2Key(
  fileItem: FileOutboxItem,
  r2Key: string,
  fileAssetId: string
): Promise<void> {
  const fileUrl = `/api/files/${encodeURIComponent(r2Key)}`;

  // Patch queued outbox payloads referencing this fileOutboxId before those outbox items sync to D1
  const pendingOutbox = await db.syncQueue.where('status').anyOf(['Pending', 'Failed']).toArray();
  for (const q of pendingOutbox) {
    const payload = q.payload ? { ...q.payload } : null;
    if (!payload) continue;
    let dirty = false;

    if (payload.pendingFileId === fileItem.id || payload.slipPendingFileId === fileItem.id) {
      payload.slipR2Key = r2Key;
      payload.fileAssetId = fileAssetId;
      payload.proofUrl = fileUrl;
      delete payload.slipPendingFileId;
      dirty = true;
    }
    if (Array.isArray(payload.attachments)) {
      payload.attachments = payload.attachments.map((att: Record<string, unknown>) => {
        if (att && att.pendingFileId === fileItem.id) {
          dirty = true;
          return { ...att, r2Key, fileAssetId, url: fileUrl, dataUrl: undefined };
        }
        return att;
      });
    }
    if (dirty) {
      await db.syncQueue.update(q.id, { payload });
    }
  }

  // Also patch local Dexie paymentProofs or fees if present
  const targetId = fileItem.entityId || fileItem.entityRecordId;
  if (fileItem.entityType === 'payment_proof' || fileItem.entityType === 'paymentProof') {
    const proofs = await db.paymentProofs.toArray();
    for (const p of proofs) {
      if (
        (p.id !== undefined && String(p.id) === targetId) ||
        p.pendingFileId === fileItem.id
      ) {
        await db.paymentProofs.update(p.id!, {
          slipR2Key: r2Key,
          proofUrl: fileUrl,
        });
      }
    }
  }
  if (fileItem.entityType === 'fees') {
    const fees = await db.fees.toArray();
    for (const f of fees) {
      if (
        (f.id !== undefined && String(f.id) === targetId) ||
        f.provisionalReceiptNumber === targetId ||
        f.slipPendingFileId === fileItem.id
      ) {
        await db.fees.update(f.id!, {
          slipR2Key: r2Key,
          slipPendingFileId: undefined,
        });
      }
    }
  }
}

export async function flushFileOutboxForUser(userId: string): Promise<{ uploaded: number; failed: number }> {
  if (!canCallCloudApi()) return { uploaded: 0, failed: 0 };
  const pendingFiles = (await db.fileOutbox.where('status').anyOf(['Pending', 'Failed']).toArray()).filter(
    (f) => f.userId === userId
  );

  let uploaded = 0;
  let failed = 0;
  for (const f of pendingFiles) {
    const res = await uploadSingleFileOutboxItem(f);
    if (res) uploaded++;
    else failed++;
  }
  return { uploaded, failed };
}

export function getR2FileUrl(r2Key: string): string {
  return resolveApiUrl(`/api/files/${encodeURIComponent(r2Key)}`);
}

export function resolveAttachmentDownloadUrl(att: {
  r2Key?: string;
  url?: string;
  dataUrl?: string;
}): string {
  if (att.r2Key) {
    return getR2FileUrl(att.r2Key);
  }
  if (att.url && att.url.startsWith('/api/files/')) {
    return resolveApiUrl(att.url);
  }
  return att.dataUrl || att.url || '';
}

export function shouldDeferMediaForLowData(): boolean {
  return getLowDataMode();
}
