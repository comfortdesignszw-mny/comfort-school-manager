import React, { useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, getCurrentSession, getSettings } from '../db';
import type { FeeTransaction, School } from '../types';
import {
  Plus,
  Download,
  CheckCircle,
  AlertCircle,
  HelpCircle,
  X,
  Search,
  Landmark,
  Edit2,
  Trash2,
  Share2,
  CheckSquare,
  Printer,
  RotateCcw,
  ShieldAlert,
  Clock,
  FileCheck2,
  Eye,
} from 'lucide-react';
import { downloadPDF } from '../utils/pdf';
import { computeStudentFeeStatus, getStudentLedgerFees } from '../utils/grading';
import { flushPendingCloudMutations } from '../services/cloudSyncService';
import Tooltip from '../components/Tooltip';
import FeesLedgerExtras from '../components/FeesLedgerExtras';
import html2pdf from 'html2pdf.js';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as RechartsTooltip,
  ResponsiveContainer,
  Legend,
} from 'recharts';

function escapeHtml(value: string | number | undefined | null): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface TenantBranding {
  name: string;
  motto: string;
  logo: string;
  phone: string;
  email: string;
  address: string;
  website: string;
  themeColor: string;
  currency: string;
  feePeriod: 'Term' | 'Month';
  standardFeeAmount: number;
}

function buildTenantBranding(school: School | undefined, activeSchoolId: string): TenantBranding {
  const settings = getSettings(activeSchoolId);
  return {
    name: school?.name || settings.schoolName || 'School Administration',
    motto: school?.motto ?? settings.schoolMotto ?? '',
    logo: school?.logo ?? settings.schoolLogo ?? '',
    phone: school?.phone ?? settings.schoolPhone ?? '',
    email: school?.email ?? settings.schoolContact ?? '',
    address: school?.address ?? settings.schoolAddress ?? '',
    website: school?.website ?? settings.schoolWebsite ?? '',
    themeColor: settings.themeColor || '#0056b3',
    currency: school?.currency || settings.currency || 'USD',
    feePeriod: school?.feePeriod || settings.feePeriod || 'Term',
    standardFeeAmount: school?.standardFeeAmount ?? settings.standardFeeAmount ?? 450,
  };
}

function buildReceiptHtml(
  fee: FeeTransaction,
  branding: TenantBranding,
  className?: string
): string {
  const expected = fee.expectedAmount ?? branding.standardFeeAmount ?? 0;
  const balance = Math.max(0, expected - (fee.amount || 0));
  const isReversed = fee.reversalStatus === 'Reversed';
  const statusLabel = isReversed
    ? 'REVERSED'
    : fee.status === 'Partial'
      ? 'PART PAYMENT'
      : fee.status.toUpperCase();
  const statusColor = isReversed
    ? '#DC2626'
    : fee.status === 'Paid'
      ? '#059669'
      : fee.status === 'Partial'
        ? '#D97706'
        : '#DC2626';

  const recordedStamp = fee.recordedAt
    ? new Date(fee.recordedAt).toLocaleString()
    : new Date(fee.date).toLocaleString();

  return `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8" />
        <title>Receipt ${escapeHtml(fee.receiptNumber || fee.id || '')}</title>
        <style>
          * { box-sizing: border-box; }
          body {
            font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
            color: #111827;
            margin: 0;
            padding: 32px;
            background: #ffffff;
          }
          .receipt-shell {
            max-width: 720px;
            margin: 0 auto;
            border: 2px solid ${escapeHtml(branding.themeColor)};
            border-radius: 12px;
            overflow: hidden;
            position: relative;
          }
          .watermark {
            position: absolute;
            top: 45%;
            left: 50%;
            transform: translate(-50%, -50%) rotate(-24deg);
            font-size: 64px;
            font-weight: 900;
            color: rgba(220, 38, 38, 0.14);
            letter-spacing: 6px;
            pointer-events: none;
            z-index: 10;
          }
          .letterhead {
            background: ${escapeHtml(branding.themeColor)};
            color: #ffffff;
            padding: 24px 28px;
            display: flex;
            align-items: center;
            gap: 20px;
          }
          .logo-wrap {
            width: 74px;
            height: 74px;
            border-radius: 12px;
            background: #ffffff;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 6px;
            flex-shrink: 0;
          }
          .logo-wrap img {
            max-width: 100%;
            max-height: 100%;
            object-fit: contain;
          }
          .logo-fallback {
            font-size: 28px;
            font-weight: 900;
            color: ${escapeHtml(branding.themeColor)};
          }
          .brand-info h1 {
            margin: 0;
            font-size: 24px;
            font-weight: 900;
            letter-spacing: -0.3px;
          }
          .brand-motto {
            margin: 3px 0 6px 0;
            font-style: italic;
            font-size: 13px;
            opacity: 0.92;
          }
          .brand-contact {
            margin: 0;
            font-size: 11.5px;
            opacity: 0.92;
            line-height: 1.45;
          }
          .doc-bar {
            background: #F8FAFC;
            border-bottom: 1px solid #E2E8F0;
            padding: 14px 28px;
            display: flex;
            justify-content: space-between;
            align-items: center;
          }
          .doc-title {
            font-size: 15px;
            font-weight: 800;
            letter-spacing: 1px;
            text-transform: uppercase;
            color: #0F172A;
          }
          .status-badge {
            display: inline-block;
            padding: 5px 14px;
            border-radius: 999px;
            font-size: 11px;
            font-weight: 800;
            letter-spacing: 0.8px;
            color: #ffffff;
            background: ${statusColor};
          }
          .body {
            padding: 24px 28px;
          }
          .meta-grid {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 14px 24px;
            margin-bottom: 22px;
            font-size: 13px;
          }
          .meta-item label {
            display: block;
            font-size: 10px;
            text-transform: uppercase;
            letter-spacing: 0.8px;
            color: #64748B;
            font-weight: 700;
            margin-bottom: 2px;
          }
          .meta-item span {
            font-weight: 700;
            color: #0F172A;
          }
          table {
            width: 100%;
            border-collapse: collapse;
            margin: 14px 0 22px 0;
            font-size: 13px;
          }
          th {
            background: #F1F5F9;
            color: #334155;
            text-transform: uppercase;
            font-size: 10.5px;
            letter-spacing: 0.6px;
            text-align: left;
            padding: 10px 12px;
            border: 1px solid #CBD5E1;
          }
          td {
            padding: 12px;
            border: 1px solid #E2E8F0;
          }
          td.right, th.right {
            text-align: right;
          }
          .summary-box {
            margin-left: auto;
            width: 280px;
            border: 1px solid #CBD5E1;
            border-radius: 8px;
            overflow: hidden;
          }
          .summary-row {
            display: flex;
            justify-content: space-between;
            padding: 9px 14px;
            font-size: 13px;
            border-bottom: 1px solid #E2E8F0;
          }
          .summary-row:last-child {
            border-bottom: none;
            background: #F8FAFC;
            font-size: 15px;
            font-weight: 900;
          }
          .audit-note {
            margin-top: 22px;
            padding: 12px 14px;
            background: #F8FAFC;
            border-left: 4px solid ${escapeHtml(branding.themeColor)};
            font-size: 11.5px;
            color: #475569;
            line-height: 1.5;
          }
          .signatures {
            margin-top: 34px;
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 40px;
            font-size: 12px;
            color: #475569;
          }
          .sig-line {
            border-top: 1px solid #64748B;
            padding-top: 6px;
            margin-top: 28px;
            font-weight: 700;
          }
          .footer {
            background: #F8FAFC;
            border-top: 1px solid #E2E8F0;
            padding: 12px 28px;
            text-align: center;
            font-size: 11px;
            color: #64748B;
          }
        </style>
      </head>
      <body>
        <div class="receipt-shell">
          ${isReversed ? '<div class="watermark">REVERSED</div>' : ''}
          <div class="letterhead">
            <div class="logo-wrap">
              ${
                branding.logo
                  ? `<img src="${escapeHtml(branding.logo)}" alt="School Logo" />`
                  : `<span class="logo-fallback">${escapeHtml(branding.name.charAt(0).toUpperCase())}</span>`
              }
            </div>
            <div class="brand-info">
              <h1>${escapeHtml(branding.name)}</h1>
              ${branding.motto ? `<p class="brand-motto">&ldquo;${escapeHtml(branding.motto)}&rdquo;</p>` : ''}
              <p class="brand-contact">
                ${escapeHtml([branding.address, branding.phone, branding.email, branding.website].filter(Boolean).join('  |  '))}
              </p>
            </div>
          </div>

          <div class="doc-bar">
            <span class="doc-title">Official Fee Payment Receipt</span>
            <span class="status-badge">${escapeHtml(statusLabel)}</span>
          </div>

          <div class="body">
            <div class="meta-grid">
              <div class="meta-item">
                <label>Receipt Number</label>
                <span>${escapeHtml(fee.receiptNumber || `PENDING-${fee.id || 'NEW'}`)}</span>
              </div>
              <div class="meta-item">
                <label>Payment Date</label>
                <span>${escapeHtml(new Date(fee.date).toLocaleDateString())}</span>
              </div>
              <div class="meta-item">
                <label>Student Full Name</label>
                <span>${escapeHtml(fee.studentName)}</span>
              </div>
              <div class="meta-item">
                <label>Class / Level</label>
                <span>${escapeHtml(className || 'Assigned Student')}</span>
              </div>
              <div class="meta-item">
                <label>Billing Period</label>
                <span>${escapeHtml(fee.termOrMonth)} (${escapeHtml(fee.paymentPeriod || branding.feePeriod)})</span>
              </div>
              <div class="meta-item">
                <label>Received By</label>
                <span>${escapeHtml(fee.recordedBy || 'Accounts Office')}</span>
              </div>
            </div>

            <table>
              <thead>
                <tr>
                  <th>Description</th>
                  <th>Period</th>
                  <th class="right">Expected (${escapeHtml(branding.currency)})</th>
                  <th class="right">Amount Paid (${escapeHtml(branding.currency)})</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>School Fees Tuition &amp; Levies</td>
                  <td>${escapeHtml(fee.termOrMonth)}</td>
                  <td class="right">${expected.toFixed(2)}</td>
                  <td class="right"><strong>${(fee.amount || 0).toFixed(2)}</strong></td>
                </tr>
              </tbody>
            </table>

            <div class="summary-box">
              <div class="summary-row">
                <span>Expected Fee</span>
                <span>${escapeHtml(branding.currency)} ${expected.toFixed(2)}</span>
              </div>
              <div class="summary-row">
                <span>Amount Paid</span>
                <span>${escapeHtml(branding.currency)} ${(fee.amount || 0).toFixed(2)}</span>
              </div>
              <div class="summary-row">
                <span>Balance Remaining</span>
                <span style="color:${balance > 0 ? '#D97706' : '#059669'}">${escapeHtml(branding.currency)} ${balance.toFixed(2)}</span>
              </div>
            </div>

            <div class="audit-note">
              <strong>Audit Verification:</strong> Entered on ${escapeHtml(recordedStamp)} by ${escapeHtml(fee.recordedBy || 'Accounts Office')}.
              ${
                isReversed
                  ? `<br/><strong style="color:#DC2626">Reversal Notice:</strong> Reversed on ${escapeHtml(fee.reversalApprovedAt ? new Date(fee.reversalApprovedAt).toLocaleString() : '')} (Approved by ${escapeHtml(fee.reversalApprovedBy || 'Administrator')}). Reason: ${escapeHtml(fee.reversalReason || 'N/A')}.`
                  : fee.reversalStatus === 'PendingApproval'
                    ? `<br/><strong style="color:#D97706">Pending Reversal:</strong> Requested by ${escapeHtml(fee.reversalRequestedBy || 'Staff')} — awaiting Administrator approval.`
                    : ''
              }
            </div>

            <div class="signatures">
              <div>
                <div class="sig-line">Bursar / Accounts Officer Signature</div>
              </div>
              <div>
                <div class="sig-line">Official School Stamp &amp; Date</div>
              </div>
            </div>
          </div>

          <div class="footer">
            ${escapeHtml(branding.name)} &bull; Official Receipt &bull; Printed ${escapeHtml(new Date().toLocaleString())}
          </div>
        </div>
      </body>
    </html>
  `;
}

function triggerReceiptPdfDownload(htmlString: string, filename: string) {
  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.width = '794px';
  iframe.style.height = '1123px';
  iframe.style.left = '-9999px';
  iframe.style.top = '-9999px';
  iframe.style.border = 'none';
  document.body.appendChild(iframe);

  const doc = iframe.contentWindow?.document;
  if (!doc) {
    document.body.removeChild(iframe);
    return;
  }

  doc.open();
  doc.write(htmlString);
  doc.close();

  setTimeout(() => {
    const el = (doc.querySelector('.receipt-shell') as HTMLElement) || doc.body;
    html2pdf()
      .set({
        margin: 8,
        filename,
        image: { type: 'jpeg' as const, quality: 0.98 },
        html2canvas: { scale: 2, useCORS: true, logging: false },
        jsPDF: { unit: 'mm' as const, format: 'a4', orientation: 'portrait' as const },
      })
      .from(el)
      .save()
      .finally(() => {
        document.body.removeChild(iframe);
      });
  }, 350);
}

export default function Fees() {
  const session = getCurrentSession();
  const activeSchoolId = session?.schoolId || 'comfort-academy';
  const role = session?.role || 'Teacher';
  const isTeacher = role === 'Teacher';
  const isBursar = role === 'Bursar';
  const isAdmin = role === 'TenantAdmin' || role === 'HeadTeacher' || role === 'PlatformOwner';
  const canWrite = isAdmin || isBursar;

  const schoolRecord = useLiveQuery(() => db.schools.get(activeSchoolId), [activeSchoolId]);
  const branding = buildTenantBranding(schoolRecord, activeSchoolId);

  const currentUserRecord = useLiveQuery(
    () => (session?.userId ? db.users.get(session.userId) : undefined),
    [session?.userId]
  );

  const allClasses = useLiveQuery(async () => {
    const list = await db.classes.toArray();
    return list.filter((c) => !c.schoolId || c.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];

  const allStudents = useLiveQuery(async () => {
    const list = await db.students.toArray();
    return list.filter((s) => !s.schoolId || s.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];

  // Determine teacher's assigned classes
  const teacherClassIds = useMemo(() => {
    if (!isTeacher) return [] as number[];
    const ids = new Set<number>(currentUserRecord?.assignedClassIds || []);
    const lowerName = (session?.fullName || '').trim().toLowerCase();
    allClasses.forEach((cls) => {
      if (!cls.id) return;
      if (lowerName && (cls.assignedTeacherName || '').trim().toLowerCase() === lowerName) {
        ids.add(cls.id);
      }
      if (
        lowerName &&
        cls.subjectTeachers?.some((st) => (st.teacherName || '').trim().toLowerCase() === lowerName)
      ) {
        ids.add(cls.id);
      }
    });
    return Array.from(ids);
  }, [isTeacher, currentUserRecord?.assignedClassIds, allClasses, session?.fullName]);

  const teacherStudents = useMemo(() => {
    if (!isTeacher) return [];
    return allStudents.filter(
      (s) => s.schoolData?.classId !== undefined && teacherClassIds.includes(s.schoolData.classId)
    );
  }, [isTeacher, allStudents, teacherClassIds]);

  const teacherStudentIds = useMemo(
    () => new Set(teacherStudents.map((s) => s.id).filter((id): id is number => id !== undefined)),
    [teacherStudents]
  );

  const classMap = useMemo(() => {
    const m = new Map<number, string>();
    allClasses.forEach((c) => {
      if (c.id !== undefined) m.set(c.id, c.name);
    });
    return m;
  }, [allClasses]);

  const studentClassName = (studentId: number): string => {
    const st = allStudents.find((s) => s.id === studentId);
    if (!st?.schoolData?.classId) return 'Unassigned';
    return classMap.get(st.schoolData.classId) || 'Assigned Class';
  };

  const [isAdding, setIsAdding] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'All' | 'Paid' | 'Partial' | 'Unpaid' | 'Reversed'>('All');
  const [notice, setNotice] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  // Quick mark paid modal
  const [markingTx, setMarkingTx] = useState<FeeTransaction | null>(null);
  const [quickReceiptNo, setQuickReceiptNo] = useState('');
  const [quickAmount, setQuickAmount] = useState('');

  // Receipt modal shown after saving or when clicking Receipt
  const [receiptPreviewFee, setReceiptPreviewFee] = useState<FeeTransaction | null>(null);

  // Reversal request modal (Bursar & Admin)
  const [reversalTarget, setReversalTarget] = useState<FeeTransaction | null>(null);
  const [reversalReason, setReversalReason] = useState('');

  // Admin delete confirmation modal
  const [deleteTarget, setDeleteTarget] = useState<FeeTransaction | null>(null);

  // Batch Selection (Admin only for delete/bulk edit; Bursar share/select)
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [isSelectMode, setIsSelectMode] = useState(false);
  const [pendingAction, setPendingAction] = useState<'delete' | 'edit' | 'share' | 'select' | null>(null);
  const [batchEditTerm, setBatchEditTerm] = useState('');
  const [batchEditStatus, setBatchEditStatus] = useState<'Paid' | 'Unpaid' | 'Partial'>('Paid');
  const [batchEditAmount, setBatchEditAmount] = useState('');
  const [showBatchEditPanel, setShowBatchEditPanel] = useState(false);
  const [editingFee, setEditingFee] = useState<FeeTransaction | null>(null);

  const showToast = (type: 'success' | 'error' | 'info', text: string) => {
    setNotice({ type, text });
    setTimeout(() => setNotice(null), 5000);
  };

  const allSchoolFees = useLiveQuery(async () => {
    const list = await db.fees.reverse().toArray();
    return list.filter((f) => !f.schoolId || f.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];

  const pendingReversals = useMemo(
    () => allSchoolFees.filter((f) => f.reversalStatus === 'PendingApproval'),
    [allSchoolFees]
  );

  const fees = useMemo(() => {
    return allSchoolFees.filter((f) => {
      if (isTeacher && teacherStudentIds.size > 0 && !teacherStudentIds.has(f.studentId)) {
        return false;
      }
      const q = searchQuery.trim().toLowerCase();
      const matchesSearch =
        !q ||
        f.studentName.toLowerCase().includes(q) ||
        (f.receiptNumber || '').toLowerCase().includes(q) ||
        (f.termOrMonth || '').toLowerCase().includes(q);
      const isRev = f.reversalStatus === 'Reversed';
      const matchesFilter =
        statusFilter === 'All'
          ? true
          : statusFilter === 'Reversed'
            ? isRev
            : !isRev && f.status === statusFilter;
      return matchesSearch && matchesFilter;
    });
  }, [allSchoolFees, isTeacher, teacherStudentIds, searchQuery, statusFilter]);

  const activeFeesForTotals = useMemo(
    () => fees.filter((f) => f.reversalStatus !== 'Reversed'),
    [fees]
  );

  const monthlyChartData = useMemo(() => {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const currentYear = new Date().getFullYear();
    const data = months.map((name) => ({ name, Paid: 0, Arrears: 0 }));
    allSchoolFees.forEach((f) => {
      if (!f.date || f.reversalStatus === 'Reversed') return;
      const d = new Date(f.date);
      if (d.getFullYear() === currentYear) {
        const mIdx = d.getMonth();
        const amt = f.amount || 0;
        if (f.status === 'Paid' || f.status === 'Partial') {
          data[mIdx].Paid += amt;
        } else {
          data[mIdx].Arrears += amt;
        }
      }
    });
    return data;
  }, [allSchoolFees]);

  const totalPaidSum = activeFeesForTotals
    .filter((f) => f.status === 'Paid' || f.status === 'Partial')
    .reduce((sum, f) => sum + (f.amount || 0), 0);

  const totalUnpaidSum = activeFeesForTotals
    .filter((f) => f.status === 'Unpaid')
    .reduce((sum, f) => sum + (f.amount || 0), 0);

  const totalBalancePartial = activeFeesForTotals
    .filter((f) => f.status === 'Partial')
    .reduce((sum, f) => sum + Math.max(0, (f.expectedAmount ?? branding.standardFeeAmount) - (f.amount || 0)), 0);

  const logAudit = async (action: string, details: string) => {
    await db.auditLogs.add({
      timestamp: new Date().toISOString(),
      actorId: session?.userId || 'system',
      actorName: session?.fullName || 'Accounts Office',
      schoolId: activeSchoolId,
      action,
      details,
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.length === fees.length) {
      setSelectedIds([]);
    } else {
      setSelectedIds(fees.map((f) => f.id!).filter(Boolean));
    }
  };

  const toggleSelectRow = (id: number) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleTriggerAction = (action: 'delete' | 'edit' | 'share' | 'select') => {
    setIsSelectMode(true);
    setPendingAction(action);
    setSelectedIds([]);
    setShowBatchEditPanel(false);
  };

  const deactivateSelectMode = () => {
    setIsSelectMode(false);
    setPendingAction(null);
    setSelectedIds([]);
    setShowBatchEditPanel(false);
  };

  const handleBatchDelete = async () => {
    if (!isAdmin) {
      showToast('error', 'Only an Administrator can delete fee records. Use Request Reversal instead.');
      return;
    }
    if (selectedIds.length === 0) {
      showToast('info', 'Select at least one record first.');
      return;
    }
    await db.fees.bulkDelete(selectedIds);
    void flushPendingCloudMutations();
    await logAudit('FEE_BATCH_DELETED', `Deleted ${selectedIds.length} fee ledger record(s).`);
    showToast('success', `Deleted ${selectedIds.length} selected record(s).`);
    deactivateSelectMode();
  };

  const handleBatchShare = () => {
    if (selectedIds.length === 0) {
      showToast('info', 'Select at least one record to share.');
      return;
    }
    const selectedRecords = fees.filter((f) => f.id && selectedIds.includes(f.id));
    const lines = selectedRecords.map(
      (f, i) =>
        `${i + 1}. ${f.studentName} | ${f.termOrMonth} | ${f.reversalStatus === 'Reversed' ? 'REVERSED' : f.status} | ${branding.currency} ${f.amount.toFixed(2)}${f.receiptNumber ? ` (Receipt: ${f.receiptNumber})` : ''}`
    );
    const totalSelPaid = selectedRecords
      .filter((f) => f.reversalStatus !== 'Reversed' && (f.status === 'Paid' || f.status === 'Partial'))
      .reduce((s, f) => s + f.amount, 0);
    const text = `${branding.name} — Fees Summary (${selectedRecords.length} Records)\nDate: ${new Date().toLocaleDateString()}\n--------------------------------\n${lines.join('\n')}\n--------------------------------\nTotal Collected: ${branding.currency} ${totalSelPaid.toFixed(2)}`;
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
    showToast('success', 'Selected fee summary copied to clipboard.');
    deactivateSelectMode();
  };

  const handleBatchEditConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite || selectedIds.length === 0) return;
    const updateObj: Partial<FeeTransaction> = { status: batchEditStatus };
    if (batchEditTerm.trim()) updateObj.termOrMonth = batchEditTerm.trim();
    if (batchEditAmount.trim()) updateObj.amount = parseFloat(batchEditAmount) || 0;
    if (batchEditStatus === 'Unpaid') updateObj.receiptNumber = '';

    for (const id of selectedIds) {
      await db.fees.update(id, updateObj);
    }
    void flushPendingCloudMutations();
    await logAudit('FEE_BATCH_UPDATED', `Batch updated ${selectedIds.length} fee ledger record(s).`);
    showToast('success', `Updated ${selectedIds.length} fee record(s).`);
    deactivateSelectMode();
  };

  const handleExportCSV = () => {
    if (fees.length === 0) {
      showToast('info', 'No fee records to export.');
      return;
    }
    const headers = [
      'Date',
      'Student Name',
      'Term/Month',
      'Period',
      'Receipt No.',
      'Expected Amount',
      'Amount Paid',
      'Status',
      'Reversal Status',
      'Recorded By',
    ];
    const rows = fees.map((f) => [
      new Date(f.date).toLocaleDateString(),
      f.studentName,
      f.termOrMonth,
      f.paymentPeriod || branding.feePeriod,
      f.receiptNumber || '',
      String(f.expectedAmount ?? branding.standardFeeAmount),
      String(f.amount),
      f.status,
      f.reversalStatus || 'None',
      f.recordedBy || '',
    ]);
    const csvContent = [headers.join(','), ...rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `fee_records_${new Date().toISOString().split('T')[0]}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleExportLedgerPDF = (subset?: FeeTransaction[]) => {
    const records = subset && subset.length > 0 ? subset : fees;
    if (records.length === 0) {
      showToast('info', 'No records to export.');
      return;
    }
    const paidSum = records
      .filter((f) => f.reversalStatus !== 'Reversed' && (f.status === 'Paid' || f.status === 'Partial'))
      .reduce((s, f) => s + f.amount, 0);
    const unpaidSum = records
      .filter((f) => f.reversalStatus !== 'Reversed' && f.status === 'Unpaid')
      .reduce((s, f) => s + f.amount, 0);

    const html = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8" />
          <title>${escapeHtml(branding.name)} — Fees Ledger</title>
          <style>
            body { font-family: system-ui, -apple-system, sans-serif; color: #111; line-height: 1.5; padding: 36px; max-width: 820px; margin: 0 auto; }
            .header { display: flex; align-items: center; border-bottom: 3px solid ${escapeHtml(branding.themeColor)}; padding-bottom: 18px; margin-bottom: 24px; gap: 18px; }
            .logo { height: 64px; width: 64px; object-fit: contain; }
            .school-info h1 { margin: 0 0 4px 0; font-size: 22px; color: ${escapeHtml(branding.themeColor)}; }
            .school-info p { margin: 0; color: #475569; font-size: 12.5px; }
            table { width: 100%; border-collapse: collapse; margin-top: 16px; font-size: 11.5px; }
            th, td { padding: 8px 10px; border: 1px solid #E2E8F0; text-align: left; }
            th { background: #F8FAFC; font-weight: 700; text-transform: uppercase; color: #475569; font-size: 10.5px; }
            td.amount { text-align: right; }
            .total-row { font-weight: 800; background: #F8FAFC; }
            .footer { margin-top: 32px; border-top: 1px solid #E2E8F0; padding-top: 14px; text-align: center; color: #64748B; font-size: 11.5px; }
          </style>
        </head>
        <body>
          <div class="header">
            ${branding.logo ? `<img src="${escapeHtml(branding.logo)}" class="logo" />` : ''}
            <div class="school-info">
              <h1>${escapeHtml(branding.name)}</h1>
              ${branding.motto ? `<p style="font-style: italic">${escapeHtml(branding.motto)}</p>` : ''}
              <p>${escapeHtml([branding.address, branding.phone, branding.email].filter(Boolean).join(' | '))}</p>
              <p style="margin-top: 6px; font-weight: 700; color: ${escapeHtml(branding.themeColor)}">Official Fees Ledger Statement &bull; ${escapeHtml(new Date().toLocaleDateString())}</p>
            </div>
          </div>
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Student Name</th>
                <th>Term / Month</th>
                <th>Receipt No.</th>
                <th>Recorded By</th>
                <th style="text-align:right">Amount (${escapeHtml(branding.currency)})</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              ${records
                .map(
                  (f) => `
                <tr>
                  <td>${escapeHtml(new Date(f.date).toLocaleDateString())}</td>
                  <td>${escapeHtml(f.studentName)}</td>
                  <td>${escapeHtml(f.termOrMonth)}</td>
                  <td>${escapeHtml(f.receiptNumber || 'Unpaid')}</td>
                  <td>${escapeHtml(f.recordedBy || '—')}</td>
                  <td class="amount">${(f.amount || 0).toFixed(2)}</td>
                  <td>${escapeHtml(f.reversalStatus === 'Reversed' ? 'REVERSED' : f.status)}</td>
                </tr>`
                )
                .join('')}
              <tr class="total-row">
                <td colspan="5" style="text-align:right">Total Collected (Active)</td>
                <td class="amount">${paidSum.toFixed(2)}</td>
                <td></td>
              </tr>
              <tr class="total-row" style="color:#DC2626">
                <td colspan="5" style="text-align:right">Total Unpaid (Active)</td>
                <td class="amount">${unpaidSum.toFixed(2)}</td>
                <td></td>
              </tr>
            </tbody>
          </table>
          <div class="footer">
            ${escapeHtml(branding.name)} &bull; ${escapeHtml(new Date().toLocaleDateString())}
          </div>
        </body>
      </html>
    `;
    downloadPDF(html, `${branding.name.replace(/[^a-zA-Z0-9_-]/g, '_')}_Fees_${new Date().toISOString().split('T')[0]}.pdf`);
  };

  const confirmMarkAsPaid = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!markingTx?.id || !canWrite) return;
    if (!quickReceiptNo.trim()) {
      showToast('error', 'Please enter a valid receipt number.');
      return;
    }
    const amt = parseFloat(quickAmount) || markingTx.amount || 0;
    const expected = markingTx.expectedAmount ?? branding.standardFeeAmount;
    const newStatus: 'Paid' | 'Partial' = expected > 0 && amt < expected ? 'Partial' : 'Paid';
    const nowIso = new Date().toISOString();

    const updatedFields: Partial<FeeTransaction> = {
      receiptNumber: quickReceiptNo.trim(),
      amount: amt,
      status: newStatus,
      recordedBy: session?.fullName || 'Accounts Office',
      recordedById: session?.userId,
      recordedAt: nowIso,
    };

    await db.fees.update(markingTx.id, updatedFields);
    void flushPendingCloudMutations();
    await logAudit(
      'FEE_MARKED_PAID',
      `Marked receipt ${quickReceiptNo.trim()} (${branding.currency} ${amt.toFixed(2)} - ${newStatus}) for ${markingTx.studentName}.`
    );
    const refreshed: FeeTransaction = { ...markingTx, ...updatedFields };
    setMarkingTx(null);
    setQuickReceiptNo('');
    setQuickAmount('');
    setReceiptPreviewFee(refreshed);
    showToast('success', `Payment confirmed for ${refreshed.studentName}. Receipt is ready.`);
  };

  const handleRequestReversal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reversalTarget?.id) return;
    if (!reversalReason.trim()) {
      showToast('error', 'Please provide a clear reason for requesting reversal.');
      return;
    }
    const nowIso = new Date().toISOString();
    await db.fees.update(reversalTarget.id, {
      reversalStatus: 'PendingApproval',
      reversalReason: reversalReason.trim(),
      reversalRequestedBy: session?.fullName || 'Bursar',
      reversalRequestedAt: nowIso,
    });
    void flushPendingCloudMutations();
    await logAudit(
      'FEE_REVERSAL_REQUESTED',
      `Requested reversal for ${reversalTarget.studentName} (${reversalTarget.receiptNumber || 'No receipt'}, ${branding.currency} ${reversalTarget.amount.toFixed(2)}). Reason: ${reversalReason.trim()}`
    );
    setReversalTarget(null);
    setReversalReason('');
    showToast('info', 'Reversal request sent to Administrator for approval.');
  };

  const handleApproveReversal = async (fee: FeeTransaction) => {
    if (!isAdmin || !fee.id) return;
    const nowIso = new Date().toISOString();
    await db.fees.update(fee.id, {
      reversalStatus: 'Reversed',
      reversalApprovedBy: session?.fullName || 'Administrator',
      reversalApprovedAt: nowIso,
    });
    void flushPendingCloudMutations();
    await logAudit(
      'FEE_REVERSAL_APPROVED',
      `Approved reversal of ${branding.currency} ${fee.amount.toFixed(2)} for ${fee.studentName} (Receipt: ${fee.receiptNumber || 'N/A'}).`
    );
    showToast('success', `Reversal approved for ${fee.studentName}. Excluded from active totals.`);
  };

  const handleRejectReversal = async (fee: FeeTransaction) => {
    if (!isAdmin || !fee.id) return;
    await db.fees.update(fee.id, {
      reversalStatus: 'None',
    });
    void flushPendingCloudMutations();
    await logAudit(
      'FEE_REVERSAL_REJECTED',
      `Rejected reversal request for ${fee.studentName} (Receipt: ${fee.receiptNumber || 'N/A'}).`
    );
    showToast('info', `Reversal request rejected for ${fee.studentName}. Payment remains active.`);
  };

  const handleConfirmAdminDelete = async () => {
    if (!isAdmin || !deleteTarget?.id) return;
    await db.fees.delete(deleteTarget.id);
    void flushPendingCloudMutations();
    await logAudit(
      'FEE_DELETED',
      `Deleted fee record for ${deleteTarget.studentName} (${branding.currency} ${deleteTarget.amount.toFixed(2)}, Receipt: ${deleteTarget.receiptNumber || 'N/A'}).`
    );
    setDeleteTarget(null);
    showToast('success', 'Billing record deleted and logged in audit trail.');
  };

  const openReceipt = (fee: FeeTransaction) => setReceiptPreviewFee(fee);

  return (
    <div className="flex flex-col h-full space-y-6">
      <div className="flex justify-between items-center flex-wrap gap-4">
        <div>
          <h2 className="text-2xl font-bold text-gray-900 dark:text-white tracking-tight">
            {isTeacher ? 'Class Fees Status (Read-Only)' : 'Fees Ledger'}
          </h2>
          <p className="text-gray-500 dark:text-slate-400 mt-1 text-sm">
            {isTeacher
              ? `View tuition payment status for students in your assigned classes (${branding.currency} ${branding.standardFeeAmount.toFixed(2)} per ${branding.feePeriod}).`
              : `Standard fee: ${branding.currency} ${branding.standardFeeAmount.toFixed(2)} per ${branding.feePeriod}. All entries carry timestamps and recorder audit trails.`}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={handleExportCSV}
            className="px-4 py-2 rounded-lg font-medium flex items-center gap-2 text-primary border border-primary/20 hover:bg-primary/5 transition-colors text-sm cursor-pointer"
          >
            <Download className="w-4 h-4" />
            Export CSV
          </button>
          <button
            onClick={() => handleExportLedgerPDF()}
            className="px-4 py-2 rounded-lg font-medium flex items-center gap-2 text-primary border border-primary/20 hover:bg-primary/5 transition-colors text-sm cursor-pointer"
          >
            <Download className="w-4 h-4" />
            Export PDF
          </button>
          {canWrite && (
            <button
              onClick={() => setIsAdding(true)}
              className="bg-primary text-white px-4 py-2 rounded-lg font-medium flex items-center gap-2 hover:bg-primary/95 transition-colors text-sm shadow-md cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              Record Payment
            </button>
          )}
        </div>
      </div>

      {notice && (
        <div
          className={`p-3.5 rounded-xl border text-sm font-semibold flex items-center justify-between gap-3 ${
            notice.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/30 dark:border-emerald-800 dark:text-emerald-300'
              : notice.type === 'error'
                ? 'bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/30 dark:border-rose-800 dark:text-rose-300'
                : 'bg-blue-50 border-blue-200 text-blue-800 dark:bg-blue-950/30 dark:border-blue-800 dark:text-blue-300'
          }`}
        >
          <span>{notice.text}</span>
          <button onClick={() => setNotice(null)} className="cursor-pointer opacity-70 hover:opacity-100">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {isTeacher && (
        <div className="p-4 rounded-xl bg-blue-50 dark:bg-cyan-950/20 border border-blue-200 dark:border-cyan-900/40 flex items-center gap-3 text-sm text-blue-900 dark:text-cyan-200">
          <Eye className="w-5 h-5 shrink-0" />
          <span>
            You have <strong>read-only</strong> access to check fee clearance for your assigned classes. Only Bursars and Administrators can log or modify payments.
          </span>
        </div>
      )}

      {isBursar && (
        <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/40 flex items-center gap-3 text-sm text-amber-900 dark:text-amber-200">
          <ShieldAlert className="w-5 h-5 shrink-0" />
          <span>
            Bursar audit control: You can record payments and print official receipts for <strong>{branding.name}</strong>. Recorded payments cannot be deleted or reversed directly — click <strong>Request Reversal</strong> for Administrator approval.
          </span>
        </div>
      )}

      {/* Admin Reversal Approval Banner */}
      {isAdmin && pendingReversals.length > 0 && (
        <div className="p-5 rounded-2xl bg-rose-50 dark:bg-rose-950/25 border-2 border-rose-300 dark:border-rose-800 space-y-3">
          <div className="flex items-center gap-2 text-rose-800 dark:text-rose-300 font-black text-base">
            <RotateCcw className="w-5 h-5" />
            Pending Payment Reversal Requests ({pendingReversals.length})
          </div>
          <div className="space-y-2.5">
            {pendingReversals.map((req) => (
              <div
                key={req.id}
                className="p-3.5 rounded-xl bg-white dark:bg-slate-900 border border-rose-200 dark:border-rose-900/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="text-sm space-y-0.5">
                  <div className="font-bold text-gray-900 dark:text-white">
                    {req.studentName} &bull; {branding.currency} {req.amount.toFixed(2)} ({req.termOrMonth})
                    {req.receiptNumber && (
                      <span className="ml-2 font-mono text-xs text-gray-500">#{req.receiptNumber}</span>
                    )}
                  </div>
                  <div className="text-xs text-gray-600 dark:text-slate-300">
                    Reason: <strong>{req.reversalReason || 'No reason provided'}</strong>
                  </div>
                  <div className="text-[11px] text-gray-500 dark:text-slate-400 flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    Requested by {req.reversalRequestedBy || 'Bursar'} on{' '}
                    {req.reversalRequestedAt ? new Date(req.reversalRequestedAt).toLocaleString() : 'recently'}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    onClick={() => handleApproveReversal(req)}
                    className="px-3.5 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold cursor-pointer"
                  >
                    Approve Reversal
                  </button>
                  <button
                    onClick={() => handleRejectReversal(req)}
                    className="px-3.5 py-2 bg-white dark:bg-slate-800 border border-gray-300 dark:border-slate-700 text-gray-700 dark:text-slate-200 hover:bg-gray-50 rounded-lg text-xs font-bold cursor-pointer"
                  >
                    Reject Request
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Teacher: Per-student clearance summary card */}
      {isTeacher && (
        <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-bold text-base text-gray-900 dark:text-white">
                Assigned Class Fee Clearance ({teacherStudents.length} Students)
              </h3>
              <p className="text-xs text-gray-500">
                Automatically detects Paid, Part Paid (&lt; {branding.currency} {branding.standardFeeAmount.toFixed(2)}), and Not Paid.
              </p>
            </div>
          </div>
          {teacherStudents.length === 0 ? (
            <p className="text-sm text-gray-500 italic">
              No students are currently in classes assigned to you. Ask your School Administrator to assign your classes.
            </p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {teacherStudents.map((st) => {
                const stFees = getStudentLedgerFees(st, allSchoolFees);
                const cls = allClasses.find((c) => c.id === st.schoolData?.classId);
                const expected = cls?.feeAmount ?? branding.standardFeeAmount;
                const status = computeStudentFeeStatus(stFees, expected);
                const paidAmt = stFees
                  .filter((f) => f.reversalStatus !== 'Reversed' && (f.status === 'Paid' || f.status === 'Partial'))
                  .reduce((sum, f) => sum + (f.amount || 0), 0);
                return (
                  <div
                    key={st.id}
                    className="p-3.5 rounded-xl border border-gray-200 dark:border-slate-800 bg-gray-50/70 dark:bg-slate-950/30 flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="font-bold text-sm text-gray-900 dark:text-white truncate">{st.fullName}</div>
                      <div className="text-[11px] text-gray-500 truncate">
                        {cls?.name || 'Class'} &bull; Paid {branding.currency} {paidAmt.toFixed(2)} / {expected.toFixed(2)}
                      </div>
                    </div>
                    <span
                      className={`shrink-0 px-2.5 py-0.5 rounded-full text-[11px] font-bold ${
                        status === 'Paid'
                          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                          : status === 'Part Paid'
                            ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                            : 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300'
                      }`}
                    >
                      {status}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {!isTeacher && (
        <FeesLedgerExtras
          schoolId={activeSchoolId}
          currency={branding.currency}
          standardFeeAmount={branding.standardFeeAmount}
          students={allStudents}
          classes={allClasses}
          fees={allSchoolFees}
          canEditDiscounts={isAdmin || isBursar}
        />
      )}

      {/* Totals KPI Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-emerald-50 dark:bg-emerald-950/20 border border-emerald-100 dark:border-emerald-900/30 p-4 rounded-xl flex items-center gap-4">
          <div className="p-3 bg-emerald-100 dark:bg-emerald-500/10 text-emerald-600 rounded-lg">
            <CheckCircle className="w-6 h-6" />
          </div>
          <div>
            <span className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 uppercase tracking-widest block">
              Total Collected (Active)
            </span>
            <span className="text-xl font-bold text-gray-900 dark:text-white">
              {branding.currency} {totalPaidSum.toLocaleString(undefined, { minimumFractionDigits: 2 })}
            </span>
          </div>
        </div>
        <div className="bg-amber-50 dark:bg-amber-950/20 border border-amber-100 dark:border-amber-900/30 p-4 rounded-xl flex items-center gap-4">
          <div className="p-3 bg-amber-100 dark:bg-amber-500/10 text-amber-600 rounded-lg">
            <Clock className="w-6 h-6" />
          </div>
          <div>
            <span className="text-xs font-semibold text-amber-700 dark:text-amber-400 uppercase tracking-widest block">
              Part-Payment Balances
            </span>
            <span className="text-xl font-bold text-gray-900 dark:text-white">
              {branding.currency} {totalBalancePartial.toLocaleString(undefined, { minimumFractionDigits: 2 })}
            </span>
          </div>
        </div>
        <div className="bg-rose-50 dark:bg-rose-950/20 border border-rose-100 dark:border-rose-900/30 p-4 rounded-xl flex items-center gap-4">
          <div className="p-3 bg-rose-100 dark:bg-rose-500/10 text-rose-600 rounded-lg">
            <AlertCircle className="w-6 h-6" />
          </div>
          <div>
            <span className="text-xs font-semibold text-rose-600 dark:text-rose-400 uppercase tracking-widest block">
              Unpaid Arrears
            </span>
            <span className="text-xl font-bold text-gray-900 dark:text-white">
              {branding.currency} {totalUnpaidSum.toLocaleString(undefined, { minimumFractionDigits: 2 })}
            </span>
          </div>
        </div>
      </div>

      {/* Monthly Fee Collection Trends Chart */}
      {!isTeacher && (
        <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-cyan-900/30 p-5 rounded-xl flex flex-col justify-between min-h-[320px]">
          <div>
            <h3 className="font-bold text-lg text-gray-950 dark:text-white">Fee Collection &amp; Arrears Trends</h3>
            <p className="text-xs text-gray-400 mt-0.5">
              Active collections vs arrears for {new Date().getFullYear()} (reversed payments excluded)
            </p>
          </div>
          <div className="w-full h-60 mt-4">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={monthlyChartData} margin={{ top: 16, right: 10, left: -16, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E2E8F0" opacity={0.2} />
                <XAxis dataKey="name" stroke="#94A3B8" fontSize={11} tickLine={false} axisLine={false} />
                <YAxis
                  stroke="#94A3B8"
                  fontSize={11}
                  tickLine={false}
                  axisLine={false}
                  tickFormatter={(value) => `${value}`}
                />
                <RechartsTooltip
                  contentStyle={{
                    backgroundColor: '#0F172A',
                    border: 'none',
                    borderRadius: '8px',
                    color: '#FFF',
                    fontSize: '12px',
                  }}
                  formatter={(value: any) => [`${branding.currency} ${Number(value).toLocaleString()}`]}
                />
                <Legend verticalAlign="top" height={32} iconType="circle" iconSize={8} wrapperStyle={{ fontSize: '11px', fontWeight: 'bold' }} />
                <Bar name={`Collected (${branding.currency})`} dataKey="Paid" fill="#10B981" radius={[4, 4, 0, 0]} maxBarSize={24} />
                <Bar name={`Arrears (${branding.currency})`} dataKey="Arrears" fill="#F43F5E" radius={[4, 4, 0, 0]} maxBarSize={24} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      {/* Main Ledger Table */}
      <div className="table-container shadow-xs flex flex-col">
        <div className="p-4 border-b border-gray-200 dark:border-slate-800 flex flex-col gap-3 bg-gray-50/50 dark:bg-slate-950/20">
          <div className="flex flex-wrap gap-3 items-center justify-between">
            <div className="relative flex-1 max-w-xs">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 w-4 h-4" />
              <input
                type="text"
                placeholder="Search student, period, or receipt..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-9 pr-4 py-1.5 bg-white dark:bg-slate-950 border border-gray-200 dark:border-cyan-900/30 rounded-lg text-sm text-gray-950 dark:text-white focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
            </div>
            <div className="flex gap-2 flex-wrap">
              {(['All', 'Paid', 'Partial', 'Unpaid', 'Reversed'] as const).map((f) => (
                <button
                  key={f}
                  onClick={() => setStatusFilter(f)}
                  className={`px-3 py-1 text-xs font-semibold rounded-full transition-colors cursor-pointer ${
                    statusFilter === f
                      ? 'bg-primary text-white shadow-xs'
                      : 'bg-white dark:bg-slate-800 border border-gray-200 dark:border-cyan-950/20 text-gray-600 dark:text-cyan-100/75 hover:bg-gray-50 dark:hover:bg-slate-700'
                  }`}
                >
                  {f === 'Partial' ? 'Part Paid' : f}
                </button>
              ))}
            </div>
          </div>

          {canWrite && (
            <div className="flex flex-wrap items-center gap-2 border-t border-gray-200/60 dark:border-slate-800 pt-3 mt-1">
              <span className="text-xs font-bold text-gray-400 uppercase tracking-wider mr-2">Controls:</span>
              <Tooltip content="Select rows to edit details">
                <button
                  onClick={() => handleTriggerAction('edit')}
                  className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 hover:bg-primary hover:text-white transition-all border border-gray-200 dark:border-cyan-900/30 cursor-pointer"
                >
                  <Edit2 className="w-3.5 h-3.5 text-primary" /> Edit Record(s)
                </button>
              </Tooltip>
              {isAdmin && (
                <Tooltip content="Select rows to permanently delete (Admin only)">
                  <button
                    onClick={() => handleTriggerAction('delete')}
                    className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 bg-white dark:bg-slate-800 text-rose-600 dark:text-rose-400 hover:bg-rose-600 hover:text-white transition-all border border-gray-200 dark:border-cyan-900/30 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" /> Delete Record(s)
                  </button>
                </Tooltip>
              )}
              <Tooltip content="Copy summary text or download PDF for selected rows">
                <button
                  onClick={() => handleTriggerAction('share')}
                  className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 hover:bg-emerald-600 hover:text-white transition-all border border-gray-200 dark:border-cyan-900/30 cursor-pointer"
                >
                  <Share2 className="w-3.5 h-3.5 text-emerald-500" /> Share Report
                </button>
              </Tooltip>
              <button
                onClick={() => handleTriggerAction('select')}
                className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 bg-primary/10 text-primary dark:text-cyan-400 hover:bg-primary hover:text-white transition-all border border-primary/20 cursor-pointer"
              >
                <CheckSquare className="w-3.5 h-3.5" /> Batch Select
              </button>
            </div>
          )}
        </div>

        {isSelectMode && canWrite && (
          <div className="bg-amber-500/5 dark:bg-cyan-950/20 border-b border-gray-200 dark:border-cyan-900/40 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <input
                  type="checkbox"
                  checked={fees.length > 0 && selectedIds.length === fees.length}
                  onChange={toggleSelectAll}
                  className="rounded text-primary h-4 w-4 cursor-pointer"
                />
                <span className="text-sm font-bold text-gray-900 dark:text-white">
                  {selectedIds.length} Selected ({pendingAction} mode)
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                {pendingAction === 'delete' && isAdmin && (
                  <button
                    onClick={handleBatchDelete}
                    disabled={selectedIds.length === 0}
                    className="px-3.5 py-1.5 bg-rose-600 disabled:opacity-40 text-white text-xs font-bold rounded-lg cursor-pointer"
                  >
                    Confirm Delete ({selectedIds.length})
                  </button>
                )}
                {(pendingAction === 'share' || pendingAction === 'select') && (
                  <>
                    <button
                      onClick={handleBatchShare}
                      disabled={selectedIds.length === 0}
                      className="px-3.5 py-1.5 bg-emerald-600 disabled:opacity-40 text-white text-xs font-bold rounded-lg cursor-pointer"
                    >
                      Copy Summary
                    </button>
                    <button
                      onClick={() => handleExportLedgerPDF(fees.filter((f) => f.id && selectedIds.includes(f.id)))}
                      disabled={selectedIds.length === 0}
                      className="px-3.5 py-1.5 bg-primary disabled:opacity-40 text-white text-xs font-bold rounded-lg cursor-pointer"
                    >
                      Export Selected PDF
                    </button>
                  </>
                )}
                {(pendingAction === 'edit' || pendingAction === 'select') && (
                  <button
                    onClick={() => setShowBatchEditPanel((v) => !v)}
                    disabled={selectedIds.length === 0}
                    className="px-3.5 py-1.5 bg-amber-500 disabled:opacity-40 text-white text-xs font-bold rounded-lg cursor-pointer"
                  >
                    {showBatchEditPanel ? 'Hide Batch Edit' : 'Batch Edit'}
                  </button>
                )}
                <button
                  onClick={deactivateSelectMode}
                  className="px-3 py-1.5 border border-gray-300 dark:border-slate-700 text-xs font-bold rounded-lg cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>

            {showBatchEditPanel && selectedIds.length > 0 && (
              <form onSubmit={handleBatchEditConfirm} className="grid grid-cols-1 sm:grid-cols-4 gap-3 pt-2 border-t border-gray-200 dark:border-slate-800">
                <input
                  type="text"
                  value={batchEditTerm}
                  onChange={(e) => setBatchEditTerm(e.target.value)}
                  className="input-field text-xs py-1.5"
                  placeholder="New Term/Month (optional)"
                />
                <input
                  type="number"
                  step="0.01"
                  value={batchEditAmount}
                  onChange={(e) => setBatchEditAmount(e.target.value)}
                  className="input-field text-xs py-1.5"
                  placeholder="New Amount (optional)"
                />
                <select
                  value={batchEditStatus}
                  onChange={(e) => setBatchEditStatus(e.target.value as any)}
                  className="input-field text-xs py-1.5"
                >
                  <option value="Paid">Paid</option>
                  <option value="Partial">Part Paid</option>
                  <option value="Unpaid">Unpaid</option>
                </select>
                <button type="submit" className="px-3 py-1.5 bg-amber-500 text-white rounded-lg text-xs font-bold cursor-pointer">
                  Apply to {selectedIds.length} row(s)
                </button>
              </form>
            )}
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[820px]">
            <thead className="table-header">
              <tr>
                {isSelectMode && canWrite && (
                  <th className="py-3 px-4 w-10 text-center">
                    <input
                      type="checkbox"
                      checked={fees.length > 0 && selectedIds.length === fees.length}
                      onChange={toggleSelectAll}
                      className="rounded text-primary h-4 w-4 cursor-pointer"
                    />
                  </th>
                )}
                <th className="py-3 px-4">Date &amp; Audit</th>
                <th className="py-3 px-4">Student</th>
                <th className="py-3 px-4">Period</th>
                <th className="py-3 px-4">Receipt No.</th>
                <th className="py-3 px-4 text-right">Amount</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-slate-800 text-sm font-medium">
              {fees.length === 0 ? (
                <tr>
                  <td colSpan={isSelectMode && canWrite ? 8 : 7} className="py-16 text-center">
                    <Landmark className="w-14 h-14 mx-auto text-gray-300 dark:text-gray-600 mb-3" strokeWidth={1} />
                    <h3 className="text-gray-900 dark:text-gray-200 font-bold text-lg mb-1">No fee records found</h3>
                    <p className="text-gray-500 text-sm mb-4">
                      {canWrite
                        ? 'Record a new student fee payment to issue an official school receipt.'
                        : 'No billing records match your assigned classes yet.'}
                    </p>
                    {canWrite && (
                      <button
                        onClick={() => setIsAdding(true)}
                        className="bg-primary/10 text-primary px-4 py-2 rounded-lg font-bold text-sm hover:bg-primary/20 inline-flex items-center gap-2 cursor-pointer"
                      >
                        <Plus className="w-4 h-4" /> Record New Payment
                      </button>
                    )}
                  </td>
                </tr>
              ) : (
                fees.map((fee) => {
                  const isChecked = fee.id ? selectedIds.includes(fee.id) : false;
                  const isReversed = fee.reversalStatus === 'Reversed';
                  const isPendingRev = fee.reversalStatus === 'PendingApproval';
                  const expected = fee.expectedAmount ?? branding.standardFeeAmount;
                  const balance = Math.max(0, expected - (fee.amount || 0));

                  return (
                    <tr
                      key={fee.id}
                      className={`table-row transition-all ${
                        isReversed ? 'opacity-60 bg-rose-50/40 dark:bg-rose-950/10' : isChecked ? 'bg-primary/5' : ''
                      }`}
                    >
                      {isSelectMode && canWrite && (
                        <td className="py-3.5 px-4 text-center">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => fee.id && toggleSelectRow(fee.id)}
                            className="rounded text-primary h-4 w-4 cursor-pointer"
                          />
                        </td>
                      )}
                      <td className="py-3.5 px-4">
                        <div className="text-gray-800 dark:text-slate-200 text-xs font-semibold">
                          {new Date(fee.date).toLocaleDateString()}
                        </div>
                        <div className="text-[11px] text-gray-500 dark:text-slate-400">
                          By: {fee.recordedBy || 'Accounts'}
                          {fee.recordedAt ? ` • ${new Date(fee.recordedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}
                        </div>
                      </td>
                      <td className="py-3.5 px-4">
                        <div className={`font-bold text-gray-950 dark:text-white ${isReversed ? 'line-through' : ''}`}>
                          {fee.studentName}
                        </div>
                        <div className="text-[11px] text-gray-500">{studentClassName(fee.studentId)}</div>
                      </td>
                      <td className="py-3.5 px-4 text-gray-700 dark:text-slate-200 text-xs">
                        <div>{fee.termOrMonth}</div>
                        <div className="text-[10px] text-gray-400">{fee.paymentPeriod || branding.feePeriod}</div>
                      </td>
                      <td className="py-3.5 px-4">
                        {fee.receiptNumber ? (
                          <span className="font-mono text-xs text-gray-700 dark:text-cyan-200 bg-gray-100 dark:bg-slate-950 border border-gray-200 dark:border-cyan-900/40 px-2 py-0.5 rounded">
                            {fee.receiptNumber}
                          </span>
                        ) : (
                          <span className="text-xs text-gray-400 italic font-semibold flex items-center gap-1">
                            <HelpCircle className="w-3 h-3 text-rose-400" /> Unpaid
                          </span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-right">
                        <div className={`font-extrabold text-gray-950 dark:text-white ${isReversed ? 'line-through text-rose-600' : ''}`}>
                          {branding.currency} {(fee.amount || 0).toFixed(2)}
                        </div>
                        {!isReversed && fee.status === 'Partial' && balance > 0 && (
                          <div className="text-[10px] text-amber-600 font-bold">
                            Bal: {branding.currency} {balance.toFixed(2)}
                          </div>
                        )}
                      </td>
                      <td className="py-3.5 px-4">
                        <div className="flex flex-col gap-1 items-start">
                          {isReversed ? (
                            <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300">
                              Reversed
                            </span>
                          ) : (
                            <span
                              className={`px-2.5 py-0.5 rounded-full text-xs font-bold ${
                                fee.status === 'Paid'
                                  ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300'
                                  : fee.status === 'Partial'
                                    ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                                    : 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300'
                              }`}
                            >
                              {fee.status === 'Partial' ? 'Part Paid' : fee.status}
                            </span>
                          )}
                          {isPendingRev && (
                            <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-300">
                              Reversal Pending
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          <Tooltip content="View, Print or Download School Receipt">
                            <button
                              onClick={() => openReceipt(fee)}
                              className="px-2 py-1 rounded border border-primary/30 bg-primary/5 text-primary hover:bg-primary hover:text-white text-xs font-bold transition-colors cursor-pointer h-7 inline-flex items-center gap-1"
                            >
                              <Printer className="w-3.5 h-3.5" />
                              Receipt
                            </button>
                          </Tooltip>

                          {canWrite && !isReversed && fee.status === 'Unpaid' && (
                            <button
                              onClick={() => {
                                setMarkingTx(fee);
                                setQuickAmount(String(fee.amount || expected || ''));
                                setQuickReceiptNo(`REC-${Date.now().toString().slice(-6)}`);
                              }}
                              className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-2 py-1 rounded text-xs cursor-pointer h-7"
                            >
                              Mark Paid
                            </button>
                          )}

                          {canWrite && !isReversed && (
                            <Tooltip content="Edit record">
                              <button
                                onClick={() => setEditingFee(fee)}
                                className="p-1 px-1.5 rounded border border-gray-200 dark:border-cyan-900/40 bg-white dark:bg-slate-800 text-gray-500 hover:text-white hover:bg-primary transition-all cursor-pointer h-7 flex items-center"
                              >
                                <Edit2 className="w-3.5 h-3.5" />
                              </button>
                            </Tooltip>
                          )}

                          {canWrite && !isReversed && !isPendingRev && (
                            <Tooltip content="Request reversal (requires Admin approval)">
                              <button
                                onClick={() => {
                                  setReversalTarget(fee);
                                  setReversalReason('');
                                }}
                                className="p-1 px-1.5 rounded border border-amber-300 bg-amber-50 text-amber-700 hover:bg-amber-600 hover:text-white transition-all cursor-pointer h-7 flex items-center gap-1 text-[11px] font-bold"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                              </button>
                            </Tooltip>
                          )}

                          {isAdmin && (
                            <Tooltip content="Delete record (Admin only)">
                              <button
                                onClick={() => setDeleteTarget(fee)}
                                className="p-1 px-1.5 rounded border border-gray-200 dark:border-cyan-900/40 bg-white dark:bg-slate-800 text-rose-500 hover:text-white hover:bg-rose-600 transition-all cursor-pointer h-7 flex items-center"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </Tooltip>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Record Payment Modal */}
      {isAdding && canWrite && (
        <FeeModal
          branding={branding}
          activeSchoolId={activeSchoolId}
          recordedByName={session?.fullName || 'Accounts Office'}
          recordedById={session?.userId || 'system'}
          onClose={() => setIsAdding(false)}
          onSaved={(savedFee) => {
            setIsAdding(false);
            setReceiptPreviewFee(savedFee);
            showToast('success', `Payment saved for ${savedFee.studentName}. Ready to print or download receipt.`);
          }}
        />
      )}

      {/* Tenant-Branded Receipt Preview / Print / Download PDF Modal */}
      {receiptPreviewFee && (
        <ReceiptModal
          fee={receiptPreviewFee}
          branding={branding}
          className={studentClassName(receiptPreviewFee.studentId)}
          onClose={() => setReceiptPreviewFee(null)}
        />
      )}

      {/* Quick Mark Paid Modal */}
      {markingTx && canWrite && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border dark:border-cyan-900/30 rounded-xl shadow-xl w-full max-w-sm p-6">
            <div className="flex justify-between items-center border-b pb-2 mb-4 dark:border-slate-800">
              <h3 className="font-bold text-lg text-gray-900 dark:text-white">Confirm Payment</h3>
              <button onClick={() => setMarkingTx(null)} className="text-gray-400 hover:text-gray-600 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={confirmMarkAsPaid} className="space-y-4">
              <p className="text-sm text-gray-600 dark:text-slate-300">
                Confirm payment for <strong className="text-gray-900 dark:text-white">{markingTx.studentName}</strong>.
              </p>
              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Amount Received ({branding.currency})</label>
                <input
                  required
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={quickAmount}
                  onChange={(e) => setQuickAmount(e.target.value)}
                  className="input-field"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Receipt Number</label>
                <input
                  required
                  type="text"
                  value={quickReceiptNo}
                  onChange={(e) => setQuickReceiptNo(e.target.value)}
                  className="input-field font-mono"
                  placeholder="e.g. REC-9824B"
                />
              </div>
              <div className="flex justify-end gap-2 pt-3 border-t dark:border-slate-800">
                <button type="button" onClick={() => setMarkingTx(null)} className="px-3.5 py-1.5 border rounded-lg text-sm font-medium cursor-pointer">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-1.5 bg-emerald-600 text-white rounded-lg text-sm font-semibold hover:bg-emerald-700 cursor-pointer">
                  Confirm &amp; Open Receipt
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Reversal Request Modal */}
      {reversalTarget && canWrite && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border-2 border-amber-400 rounded-xl shadow-xl w-full max-w-md p-6 space-y-4">
            <div className="flex justify-between items-center">
              <h3 className="font-bold text-lg text-gray-900 dark:text-white flex items-center gap-2">
                <RotateCcw className="w-5 h-5 text-amber-600" /> Request Payment Reversal
              </h3>
              <button onClick={() => setReversalTarget(null)} className="text-gray-400 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-sm text-gray-600 dark:text-slate-300">
              Reversing <strong>{reversalTarget.studentName}</strong> ({branding.currency} {reversalTarget.amount.toFixed(2)}, Receipt:{' '}
              <code>{reversalTarget.receiptNumber || 'Unpaid'}</code>) requires Administrator approval.
            </p>
            <form onSubmit={handleRequestReversal} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Reason for Reversal</label>
                <textarea
                  required
                  rows={3}
                  value={reversalReason}
                  onChange={(e) => setReversalReason(e.target.value)}
                  className="input-field text-sm"
                  placeholder="e.g. Duplicate entry, wrong student selected, bounced transfer..."
                />
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setReversalTarget(null)} className="px-4 py-2 border rounded-lg text-sm font-semibold cursor-pointer">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-sm font-bold cursor-pointer">
                  Submit for Approval
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Admin Delete Confirmation Modal */}
      {deleteTarget && isAdmin && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border-2 border-rose-500 rounded-xl shadow-xl w-full max-w-md p-6 space-y-4">
            <h3 className="font-black text-lg text-rose-700 dark:text-rose-400">Delete Fee Record?</h3>
            <p className="text-sm text-gray-700 dark:text-slate-200">
              Permanently remove the ledger entry for <strong>{deleteTarget.studentName}</strong> ({branding.currency} {deleteTarget.amount.toFixed(2)})? Consider requesting a Reversal instead to keep a complete audit history.
            </p>
            <div className="flex justify-end gap-2">
              <button onClick={() => setDeleteTarget(null)} className="px-4 py-2 border rounded-lg text-sm font-semibold cursor-pointer">
                Cancel
              </button>
              <button onClick={handleConfirmAdminDelete} className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-sm font-bold cursor-pointer">
                Yes, Delete Permanently
              </button>
            </div>
          </div>
        </div>
      )}

      {editingFee && canWrite && (
        <IndividualEditModal
          fee={editingFee}
          branding={branding}
          activeSchoolId={activeSchoolId}
          actorName={session?.fullName || 'Accounts Office'}
          actorId={session?.userId || 'system'}
          onClose={() => setEditingFee(null)}
          onSaved={() => {
            setEditingFee(null);
            showToast('success', 'Fee record updated and logged in audit trail.');
          }}
        />
      )}
    </div>
  );
}

function ReceiptModal({
  fee,
  branding,
  className,
  onClose,
}: {
  fee: FeeTransaction;
  branding: TenantBranding;
  className?: string;
  onClose: () => void;
}) {
  const html = useMemo(() => buildReceiptHtml(fee, branding, className), [fee, branding, className]);
  const expected = fee.expectedAmount ?? branding.standardFeeAmount;
  const balance = Math.max(0, expected - (fee.amount || 0));
  const safeFile = `${branding.name.replace(/[^a-zA-Z0-9_-]/g, '_')}_Receipt_${(fee.receiptNumber || fee.id || 'payment').toString().replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`;

  return (
    <div className="fixed inset-0 bg-black/65 z-[90] flex items-center justify-center p-3 sm:p-4 backdrop-blur-xs">
      <div className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-2xl shadow-2xl w-full max-w-xl max-h-[92vh] flex flex-col overflow-hidden">
        <div className="flex items-center justify-between p-4 border-b border-gray-200 dark:border-slate-800 bg-gray-50 dark:bg-slate-950">
          <div className="flex items-center gap-2 font-bold text-gray-900 dark:text-white">
            <FileCheck2 className="w-5 h-5 text-emerald-600" />
            Official School Receipt Ready
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 cursor-pointer p-1">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto flex-1 space-y-4">
          <div className="rounded-xl border-2 overflow-hidden" style={{ borderColor: branding.themeColor }}>
            <div className="p-4 text-white flex items-center gap-3" style={{ backgroundColor: branding.themeColor }}>
              {branding.logo ? (
                <img src={branding.logo} alt={branding.name} className="w-12 h-12 rounded-lg bg-white p-1 object-contain" />
              ) : (
                <div className="w-12 h-12 rounded-lg bg-white flex items-center justify-center font-black text-xl" style={{ color: branding.themeColor }}>
                  {branding.name.charAt(0).toUpperCase()}
                </div>
              )}
              <div className="min-w-0">
                <h4 className="font-black text-lg leading-tight truncate">{branding.name}</h4>
                {branding.motto && <p className="text-xs italic opacity-90 truncate">{branding.motto}</p>}
                <p className="text-[11px] opacity-90 truncate">
                  {[branding.phone, branding.email, branding.address].filter(Boolean).join(' • ')}
                </p>
              </div>
            </div>
            <div className="p-4 bg-white dark:bg-slate-900 space-y-3 text-sm">
              <div className="flex justify-between items-center border-b border-gray-100 dark:border-slate-800 pb-2">
                <span className="font-bold text-gray-500 uppercase text-xs">Receipt #{fee.receiptNumber || `PENDING-${fee.id}`}</span>
                <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800">
                  {fee.reversalStatus === 'Reversed' ? 'REVERSED' : fee.status === 'Partial' ? 'PART PAYMENT' : fee.status.toUpperCase()}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div>
                  <span className="text-gray-400 block uppercase font-bold">Student</span>
                  <span className="font-bold text-gray-900 dark:text-white">{fee.studentName}</span>
                </div>
                <div>
                  <span className="text-gray-400 block uppercase font-bold">Class</span>
                  <span className="font-bold text-gray-900 dark:text-white">{className || 'Assigned'}</span>
                </div>
                <div>
                  <span className="text-gray-400 block uppercase font-bold">Period</span>
                  <span className="font-bold text-gray-900 dark:text-white">{fee.termOrMonth} ({fee.paymentPeriod || branding.feePeriod})</span>
                </div>
                <div>
                  <span className="text-gray-400 block uppercase font-bold">Received By</span>
                  <span className="font-bold text-gray-900 dark:text-white">{fee.recordedBy || 'Accounts Office'}</span>
                </div>
              </div>
              <div className="p-3 rounded-lg bg-gray-50 dark:bg-slate-800 space-y-1 text-xs">
                <div className="flex justify-between">
                  <span>Expected Fee</span>
                  <span className="font-semibold">{branding.currency} {expected.toFixed(2)}</span>
                </div>
                <div className="flex justify-between font-bold text-sm text-gray-900 dark:text-white">
                  <span>Amount Paid</span>
                  <span>{branding.currency} {(fee.amount || 0).toFixed(2)}</span>
                </div>
                <div className="flex justify-between font-bold">
                  <span>Balance Remaining</span>
                  <span className={balance > 0 ? 'text-amber-600' : 'text-emerald-600'}>
                    {branding.currency} {balance.toFixed(2)}
                  </span>
                </div>
              </div>
            </div>
          </div>
          <p className="text-xs text-gray-500 text-center">
            This receipt uses <strong>{branding.name}</strong>’s official letterhead and contact details.
          </p>
        </div>

        <div className="p-4 border-t border-gray-200 dark:border-slate-800 bg-gray-50 dark:bg-slate-950 flex flex-wrap justify-end gap-2">
          <button
            onClick={() => downloadPDF(html, safeFile)}
            className="px-4 py-2 border border-gray-300 dark:border-slate-700 bg-white dark:bg-slate-800 rounded-xl text-sm font-bold flex items-center gap-2 cursor-pointer"
          >
            <Printer className="w-4 h-4" /> Print Receipt
          </button>
          <button
            onClick={() => triggerReceiptPdfDownload(html, safeFile)}
            className="px-4 py-2 bg-primary text-white rounded-xl text-sm font-bold flex items-center gap-2 hover:opacity-95 cursor-pointer"
          >
            <Download className="w-4 h-4" /> Download PDF Receipt
          </button>
        </div>
      </div>
    </div>
  );
}

function FeeModal({
  branding,
  activeSchoolId,
  recordedByName,
  recordedById,
  onClose,
  onSaved,
}: {
  branding: TenantBranding;
  activeSchoolId: string;
  recordedByName: string;
  recordedById: string;
  onClose: () => void;
  onSaved: (fee: FeeTransaction) => void;
}) {
  const [studentName, setStudentName] = useState('');
  const [typeMode, setTypeMode] = useState<'import' | 'manual'>('import');
  const [term, setTerm] = useState(branding.feePeriod === 'Month' ? new Date().toLocaleString('default', { month: 'long', year: 'numeric' }) : 'Term 1');
  const [paymentPeriod, setPaymentPeriod] = useState<'Term' | 'Month'>(branding.feePeriod);
  const [receipt, setReceipt] = useState(`REC-${Date.now().toString().slice(-6)}`);
  const [expectedAmount, setExpectedAmount] = useState(String(branding.standardFeeAmount || 450));
  const [amount, setAmount] = useState(String(branding.standardFeeAmount || 450));
  const [selectedStudentId, setSelectedStudentId] = useState<number>(0);

  const studentsList = useLiveQuery(async () => {
    const list = await db.students.toArray();
    return list.filter((s) => !s.schoolId || s.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];

  const classesList = useLiveQuery(async () => {
    const list = await db.classes.toArray();
    return list.filter((c) => !c.schoolId || c.schoolId === activeSchoolId);
  }, [activeSchoolId]) || [];

  const handleStudentSelect = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const sId = parseInt(e.target.value, 10) || 0;
    setSelectedStudentId(sId);
    const found = studentsList.find((s) => s.id === sId);
    if (found) {
      setStudentName(found.fullName);
      const cls = classesList.find((c) => c.id === found.schoolData?.classId);
      if (cls?.feeAmount && cls.feeAmount > 0) {
        setExpectedAmount(String(cls.feeAmount));
      }
    } else {
      setStudentName('');
    }
  };

  const numAmount = parseFloat(amount) || 0;
  const numExpected = parseFloat(expectedAmount) || 0;
  const autoStatus: 'Paid' | 'Partial' | 'Unpaid' =
    receipt.trim() === '' || numAmount <= 0
      ? 'Unpaid'
      : numExpected > 0 && numAmount < numExpected
        ? 'Partial'
        : 'Paid';

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!studentName.trim()) return;

    const nowIso = new Date().toISOString();
    const record: FeeTransaction = {
      schoolId: activeSchoolId,
      studentId: selectedStudentId,
      studentName: studentName.trim(),
      termOrMonth: term.trim(),
      paymentPeriod,
      expectedAmount: numExpected,
      receiptNumber: receipt.trim(),
      amount: numAmount,
      status: autoStatus,
      date: nowIso,
      recordedBy: recordedByName,
      recordedById,
      recordedAt: nowIso,
      reversalStatus: 'None',
    };

    const newId = await db.fees.add(record);
    void flushPendingCloudMutations();
    await db.auditLogs.add({
      timestamp: nowIso,
      actorId: recordedById,
      actorName: recordedByName,
      schoolId: activeSchoolId,
      action: 'FEE_PAYMENT_RECORDED',
      details: `Recorded ${autoStatus} payment of ${branding.currency} ${numAmount.toFixed(2)} (Expected: ${numExpected.toFixed(2)}) for ${record.studentName} — Receipt: ${record.receiptNumber || 'None'}.`,
    });

    onSaved({ ...record, id: Number(newId) });
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 border dark:border-cyan-900/40 rounded-xl shadow-xl w-full max-w-md flex flex-col max-h-[88vh] overflow-hidden">
        <div className="flex justify-between items-center p-4 border-b dark:border-slate-800 bg-gray-50/60 dark:bg-slate-950/30">
          <h3 className="font-bold text-lg text-gray-900 dark:text-white flex items-center gap-2">
            <Landmark className="w-5 h-5 text-primary" /> Record Fee Payment
          </h3>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 p-1 cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSave} className="flex-1 flex flex-col min-h-0">
          <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0 text-left">
            <div className="bg-gray-100 dark:bg-slate-800 p-1 rounded-lg flex gap-1">
              <button
                type="button"
                onClick={() => {
                  setTypeMode('import');
                  setSelectedStudentId(0);
                  setStudentName('');
                }}
                className={`flex-1 py-1.5 rounded text-xs font-bold cursor-pointer ${
                  typeMode === 'import' ? 'bg-primary text-white' : 'text-gray-600 dark:text-slate-300'
                }`}
              >
                Select Registered Student
              </button>
              <button
                type="button"
                onClick={() => {
                  setTypeMode('manual');
                  setSelectedStudentId(0);
                  setStudentName('');
                }}
                className={`flex-1 py-1.5 rounded text-xs font-bold cursor-pointer ${
                  typeMode === 'manual' ? 'bg-primary text-white' : 'text-gray-600 dark:text-slate-300'
                }`}
              >
                Manual Name
              </button>
            </div>

            <div>
              <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Student</label>
              {typeMode === 'import' ? (
                <select required value={selectedStudentId} onChange={handleStudentSelect} className="input-field">
                  <option value={0}>-- Choose student --</option>
                  {studentsList.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.fullName} ({s.nationalId})
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  required
                  type="text"
                  value={studentName}
                  onChange={(e) => setStudentName(e.target.value)}
                  className="input-field"
                  placeholder="Enter student full name"
                />
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Fee Period Type</label>
                <select
                  value={paymentPeriod}
                  onChange={(e) => setPaymentPeriod(e.target.value as 'Term' | 'Month')}
                  className="input-field"
                >
                  <option value="Term">Per Term</option>
                  <option value="Month">Per Month</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Term / Month Label</label>
                <input required type="text" value={term} onChange={(e) => setTerm(e.target.value)} className="input-field" placeholder="e.g. Term 1" />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Expected Fee ({branding.currency})</label>
                <input
                  required
                  type="number"
                  step="0.01"
                  min={0}
                  value={expectedAmount}
                  onChange={(e) => setExpectedAmount(e.target.value)}
                  className="input-field"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Amount Paid ({branding.currency})</label>
                <input
                  required
                  type="number"
                  step="0.01"
                  min={0}
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  className="input-field"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Receipt Number (leave blank for unpaid)</label>
              <input type="text" value={receipt} onChange={(e) => setReceipt(e.target.value)} className="input-field font-mono" />
            </div>

            <div
              className={`p-3 rounded-lg border text-xs font-medium ${
                autoStatus === 'Paid'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/20 dark:border-emerald-800 dark:text-emerald-300'
                  : autoStatus === 'Partial'
                    ? 'bg-amber-50 border-amber-200 text-amber-800 dark:bg-amber-950/20 dark:border-amber-800 dark:text-amber-300'
                    : 'bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/20 dark:border-rose-800 dark:text-rose-300'
              }`}
            >
              Auto-detected status: <strong>{autoStatus === 'Partial' ? 'Part Paid' : autoStatus}</strong>
              {autoStatus === 'Partial' && (
                <span> — Balance remaining: {branding.currency} {(numExpected - numAmount).toFixed(2)}</span>
              )}
            </div>
            <p className="text-[11px] text-gray-500">
              Audit trail: Entered by <strong>{recordedByName}</strong> with automatic timestamp.
            </p>
          </div>

          <div className="flex justify-end gap-3 p-4 border-t dark:border-slate-800 bg-gray-50/60 dark:bg-slate-950/20">
            <button onClick={onClose} type="button" className="px-4 py-2 border rounded-lg text-sm cursor-pointer">
              Cancel
            </button>
            <button type="submit" className="px-4 py-2 bg-primary text-white rounded-lg text-sm font-bold hover:opacity-95 cursor-pointer">
              Save &amp; Generate Receipt
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function IndividualEditModal({
  fee,
  branding,
  activeSchoolId,
  actorName,
  actorId,
  onClose,
  onSaved,
}: {
  fee: FeeTransaction;
  branding: TenantBranding;
  activeSchoolId: string;
  actorName: string;
  actorId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [studentName, setStudentName] = useState(fee.studentName);
  const [term, setTerm] = useState(fee.termOrMonth);
  const [receipt, setReceipt] = useState(fee.receiptNumber || '');
  const [expectedAmount, setExpectedAmount] = useState(String(fee.expectedAmount ?? branding.standardFeeAmount));
  const [amount, setAmount] = useState(String(fee.amount));
  const [status, setStatus] = useState<'Paid' | 'Partial' | 'Unpaid'>(fee.status);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fee.id || !studentName.trim()) return;
    const numAmt = parseFloat(amount) || 0;
    const numExp = parseFloat(expectedAmount) || 0;
    const finalStatus =
      receipt.trim() === '' ? 'Unpaid' : numExp > 0 && numAmt < numExp && status === 'Paid' ? 'Partial' : status;

    await db.fees.update(fee.id, {
      studentName: studentName.trim(),
      termOrMonth: term.trim(),
      receiptNumber: receipt.trim(),
      expectedAmount: numExp,
      amount: numAmt,
      status: finalStatus,
    });
    void flushPendingCloudMutations();
    await db.auditLogs.add({
      timestamp: new Date().toISOString(),
      actorId,
      actorName,
      schoolId: activeSchoolId,
      action: 'FEE_UPDATED',
      details: `Updated fee record for ${studentName.trim()} to ${branding.currency} ${numAmt.toFixed(2)} (${finalStatus}).`,
    });
    onSaved();
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 border dark:border-cyan-900/40 rounded-xl shadow-xl w-full max-w-md flex flex-col max-h-[85vh] overflow-hidden">
        <div className="flex justify-between items-center p-4 border-b dark:border-slate-800">
          <h3 className="font-bold text-lg text-gray-900 dark:text-white flex items-center gap-2">
            <Edit2 className="w-5 h-5 text-primary" /> Edit Fee Record
          </h3>
          <button onClick={onClose} className="text-gray-400 cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSave} className="p-5 space-y-4 overflow-y-auto">
          <div>
            <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Student Name</label>
            <input required type="text" value={studentName} onChange={(e) => setStudentName(e.target.value)} className="input-field" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Term / Month</label>
              <input required type="text" value={term} onChange={(e) => setTerm(e.target.value)} className="input-field" />
            </div>
            <div>
              <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Receipt No.</label>
              <input type="text" value={receipt} onChange={(e) => setReceipt(e.target.value)} className="input-field font-mono" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Expected ({branding.currency})</label>
              <input type="number" step="0.01" value={expectedAmount} onChange={(e) => setExpectedAmount(e.target.value)} className="input-field" />
            </div>
            <div>
              <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Paid ({branding.currency})</label>
              <input required type="number" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className="input-field" />
            </div>
          </div>
          <div>
            <label className="block text-xs font-bold text-gray-500 uppercase mb-1">Status</label>
            <select value={status} onChange={(e) => setStatus(e.target.value as any)} className="input-field">
              <option value="Paid">Paid</option>
              <option value="Partial">Part Paid</option>
              <option value="Unpaid">Unpaid</option>
            </select>
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t dark:border-slate-800">
            <button onClick={onClose} type="button" className="px-4 py-2 border rounded-lg text-sm cursor-pointer">
              Cancel
            </button>
            <button type="submit" className="px-4 py-2 bg-primary text-white rounded-lg text-sm font-bold cursor-pointer">
              Save Changes
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
