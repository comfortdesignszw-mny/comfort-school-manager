import type { AssignmentAttachment, Student, FeeTransaction } from '../types';
import { db } from '../db';
import { resolveAttachmentDownloadUrl } from '../services/r2FileService';
import { compressImageFile } from './imageCompression';

export const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024; // 4 MB safe local/offline limit

const ALLOWED_EXTENSIONS = [
  '.pdf',
  '.doc',
  '.docx',
  '.txt',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
];

export function validateAttachmentFile(file: File): string | null {
  if (file.size > MAX_ATTACHMENT_BYTES) {
    return `"${file.name}" is larger than 4 MB. Please upload a smaller file or compressed image.`;
  }
  const lower = file.name.toLowerCase();
  const extOk = ALLOWED_EXTENSIONS.some((ext) => lower.endsWith(ext));
  const mimeOk =
    file.type.startsWith('image/') ||
    file.type === 'application/pdf' ||
    file.type === 'text/plain' ||
    file.type.includes('word') ||
    file.type.includes('document');
  if (!extOk && !mimeOk) {
    return `"${file.name}" is not a supported format. Allowed: PDF, DOC, DOCX, TXT, PNG, JPG, GIF, WEBP.`;
  }
  return null;
}

export async function readFileAsAttachment(file: File): Promise<AssignmentAttachment> {
  const prepared = file.type.startsWith('image/')
    ? await compressImageFile(file, {
        maxDimension: 1280,
        targetMaxBytes: 240 * 1024,
        initialQuality: 0.7,
      })
    : file;

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve({
        name: prepared.name,
        type: prepared.type || 'application/octet-stream',
        size: prepared.size,
        dataUrl: String(reader.result || ''),
      });
    };
    reader.onerror = () => reject(new Error(`Could not read "${prepared.name}".`));
    reader.readAsDataURL(prepared);
  });
}

export function downloadAttachment(att: AssignmentAttachment) {
  const safeName = (att.name || 'attachment').replace(/[^a-zA-Z0-9._-]/g, '_');
  if (att.dataUrl) {
    const a = document.createElement('a');
    a.href = att.dataUrl;
    a.download = safeName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    return;
  }
  const remoteUrl = resolveAttachmentDownloadUrl(att);
  if (remoteUrl) {
    const a = document.createElement('a');
    a.href = remoteUrl;
    a.download = safeName;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    return;
  }
  if (att.pendingFileId) {
    void db.fileOutbox.get(att.pendingFileId).then((item) => {
      if (!item?.blob) return;
      const objUrl = URL.createObjectURL(item.blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = safeName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(objUrl), 2000);
    });
  }
}

export function calculateLetterGrade(percent: number): string {
  if (percent >= 80) return 'A';
  if (percent >= 70) return 'B';
  if (percent >= 60) return 'C';
  if (percent >= 50) return 'D';
  if (percent >= 40) return 'E';
  return 'U';
}

/**
 * Zimbabwe Primary (Grade 6 / 7) unit conversion (lower is better: 1 = Distinction, 9 = Fail).
 */
export function calculatePrimaryUnit(percent: number): number {
  if (percent >= 80) return 1;
  if (percent >= 70) return 2;
  if (percent >= 60) return 3;
  if (percent >= 50) return 4;
  if (percent >= 45) return 5;
  if (percent >= 40) return 6;
  if (percent >= 30) return 7;
  if (percent >= 20) return 8;
  return 9;
}

/**
 * Zimbabwe A-Level (Lower / Upper 6 — Form 5 & 6) points per subject (max 5 points).
 */
export function calculateALevelPoints(percent: number): number {
  if (percent >= 75) return 5; // A
  if (percent >= 65) return 4; // B
  if (percent >= 55) return 3; // C
  if (percent >= 50) return 2; // D
  if (percent >= 45) return 1; // E
  return 0; // O / F
}

export type GradingMode = 'auto' | 'units' | 'points' | 'standard';

export function detectClassGradingMode(className: string): 'units' | 'points' | 'standard' {
  const n = (className || '').toLowerCase();
  if (/grade\s*[67]|primary/.test(n)) return 'units';
  if (/form\s*[56]|lower\s*6|upper\s*6|a[- ]?level|l6|u6/.test(n)) return 'points';
  return 'standard';
}

export interface StudentPerformanceSummary {
  studentId: number;
  fullName: string;
  averagePercent: number;
  subjectsCount: number;
  subjectsPassed: number;
  totalUnits: number;
  totalPoints: number;
  position: number;
}

export function computeClassRankings(students: Student[]): StudentPerformanceSummary[] {
  const rows: StudentPerformanceSummary[] = students
    .filter((s) => s.id !== undefined)
    .map((s) => {
      const marks = s.schoolData?.marks || {};
      const scores = Object.values(marks)
        .map((v) => Number(v))
        .filter((v) => !Number.isNaN(v));
      const subjectsCount = scores.length;
      const averagePercent =
        subjectsCount > 0
          ? Math.round((scores.reduce((a, b) => a + b, 0) / subjectsCount) * 10) / 10
          : 0;
      const subjectsPassed = scores.filter((sc) => sc >= 50).length;
      const totalUnits = scores.reduce((sum, sc) => sum + calculatePrimaryUnit(sc), 0);
      const totalPoints = scores.reduce((sum, sc) => sum + calculateALevelPoints(sc), 0);
      return {
        studentId: s.id!,
        fullName: s.fullName,
        averagePercent,
        subjectsCount,
        subjectsPassed,
        totalUnits,
        totalPoints,
        position: 0,
      };
    });

  rows.sort((a, b) => b.averagePercent - a.averagePercent || b.subjectsPassed - a.subjectsPassed);
  rows.forEach((r, idx) => {
    r.position = idx === 0 ? 1 : r.averagePercent === rows[idx - 1].averagePercent ? rows[idx - 1].position : idx + 1;
  });
  return rows;
}

export function formatOrdinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

/**
 * Match all Ledger fee transactions belonging to a student by studentId OR normalized studentName
 * (within the same school when schoolId is present), preventing mismatches after sync or manual ledger entry.
 */
export function getStudentLedgerFees(
  student: Pick<Student, 'id' | 'fullName' | 'schoolId'> | null | undefined,
  allFees: FeeTransaction[]
): FeeTransaction[] {
  if (!student) return [];
  const targetSchool = (student.schoolId || '').trim().toLowerCase();
  const targetName = (student.fullName || '').trim().toLowerCase().replace(/\s+/g, ' ');

  return allFees.filter((f) => {
    const feeSchool = (f.schoolId || '').trim().toLowerCase();
    if (targetSchool && feeSchool && targetSchool !== feeSchool) return false;
    if (student.id !== undefined && f.studentId === student.id) return true;
    const feeName = (f.studentName || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (targetName && feeName && targetName === feeName) return true;
    return false;
  });
}

export function computeStudentFeeStatus(
  studentFees: FeeTransaction[],
  expectedAmount: number
): 'Paid' | 'Part Paid' | 'Not Paid' {
  const active = studentFees.filter((f) => f.reversalStatus !== 'Reversed');
  const paidOrPartial = active.filter((f) => f.status === 'Paid' || f.status === 'Partial');
  const paidSum = paidOrPartial.reduce((sum, f) => sum + (Number(f.amount) || 0), 0);

  if (paidSum <= 0) return 'Not Paid';

  // If the student has an explicitly Paid ledger entry covering its own expected amount and no unpaid balance entry remains
  const hasFullPaidEntry = active.some((f) => {
    if (f.status !== 'Paid') return false;
    const amt = Number(f.amount) || 0;
    const entryExpected = Number(f.expectedAmount) || 0;
    if (amt <= 0) return false;
    if (entryExpected > 0 && amt >= entryExpected) return true;
    return expectedAmount > 0 ? amt >= expectedAmount : true;
  });
  const hasUnpaidEntry = active.some((f) => f.status === 'Unpaid');

  if (hasFullPaidEntry && !hasUnpaidEntry) return 'Paid';
  if (expectedAmount > 0 && paidSum < expectedAmount) return 'Part Paid';
  return 'Paid';
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
