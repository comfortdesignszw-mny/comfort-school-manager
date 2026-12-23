import html2pdf from 'html2pdf.js';
import html2canvas from 'html2canvas';

export const downloadElementAsImage = async (element: HTMLElement, filename: string) => {
  const originalGetComputedStyle = window.getComputedStyle;
  window.getComputedStyle = function(elt, pseudoElt) {
    const computedStyle = originalGetComputedStyle(elt, pseudoElt);
    return new Proxy(computedStyle, {
      get(target, prop, receiver) {
        const val = target[prop as keyof CSSStyleDeclaration];
        if (typeof val === 'function') {
          return function(...args: any[]) {
            const res = (val as Function).apply(target, args);
            if (typeof res === 'string' && res.includes('oklch')) return 'rgba(0, 0, 0, 0)';
            return res;
          };
        }
        if (typeof val === 'string' && val.includes('oklch')) {
          return 'rgba(0, 0, 0, 0)';
        }
        return val;
      }
    });
  };

  try {
    const canvas = await html2canvas(element, {
      scale: 3,
      useCORS: true,
      logging: false,
    });
    
    const link = document.createElement('a');
    link.download = filename;
    link.href = canvas.toDataURL('image/jpeg', 1.0);
    link.click();
  } catch (err) {
    console.error("Image generation failed:", err);
  } finally {
    window.getComputedStyle = originalGetComputedStyle;
  }
};

export const downloadElementAsPDF = (element: HTMLElement, filename: string, isIDCard: boolean = false) => {
  const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
  
  // Temporarily patch getComputedStyle to bypass html2canvas oklch parser bugs
  const originalGetComputedStyle = window.getComputedStyle;
  window.getComputedStyle = function(elt, pseudoElt) {
    const computedStyle = originalGetComputedStyle(elt, pseudoElt);
    return new Proxy(computedStyle, {
      get(target, prop, receiver) {
        const val = target[prop as keyof CSSStyleDeclaration];
        if (typeof val === 'function') {
          return function(...args: any[]) {
            const res = (val as Function).apply(target, args);
            if (typeof res === 'string' && res.includes('oklch')) return 'rgba(0, 0, 0, 0)';
            return res;
          };
        }
        if (typeof val === 'string' && val.includes('oklch')) {
          return 'rgba(0, 0, 0, 0)';
        }
        return val;
      }
    });
  };

  const opt = {
    margin:       isIDCard ? 0 : 10,
    filename:     filename,
    image:        { type: 'jpeg' as const, quality: 1 },
    pagebreak:    isIDCard ? { mode: ['avoid-all'] } : { mode: ['css', 'legacy'] },
    html2canvas:  { 
      scale: isMobile ? 3 : 4, 
      useCORS: true, 
      logging: false, 
      windowWidth: isIDCard ? 324 : undefined,
      windowHeight: isIDCard ? 516 : undefined,
      width: isIDCard ? 324 : undefined,
      height: isIDCard ? 516 : undefined
    },
    jsPDF:        isIDCard ? { unit: 'mm' as const, format: [54, 86] as [number, number], orientation: 'portrait' as const } : { unit: 'mm' as const, format: 'a4', orientation: 'portrait' as const }
  };

  html2pdf().set(opt).from(element).save().then(() => {
    window.getComputedStyle = originalGetComputedStyle;
  }).catch((err: any) => {
    window.getComputedStyle = originalGetComputedStyle;
    console.error("PDF generation failed:", err);
  });
};

export const downloadPDF = (htmlString: string, filename: string) => {
  const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
  
  if (isMobile || filename.includes('IDCard')) {
    // True download for mobile devices and ID cards using html2pdf
    const iframe = document.createElement('iframe');
    iframe.style.position = 'absolute';
    iframe.style.width = '1024px';
    iframe.style.height = '1024px';
    iframe.style.top = '-9999px';
    iframe.style.left = '-9999px';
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

    const isIDCard = filename.includes('IDCard');
    
    // Give external fonts and images time to load
    setTimeout(() => {
      const element = isIDCard ? ((doc.querySelector('.id-card') as HTMLElement) || doc.body) : doc.body;

      // Temporarily patch getComputedStyle to bypass html2canvas oklch parser bugs
      const originalGetComputedStyle = window.getComputedStyle;
      window.getComputedStyle = function(elt, pseudoElt) {
        const computedStyle = originalGetComputedStyle(elt, pseudoElt);
        return new Proxy(computedStyle, {
          get(target, prop, receiver) {
            const val = target[prop as keyof CSSStyleDeclaration];
            if (typeof val === 'function') {
              return function(...args: any[]) {
                const res = (val as Function).apply(target, args);
                if (typeof res === 'string' && res.includes('oklch')) return 'rgba(0, 0, 0, 0)';
                return res;
              };
            }
            if (typeof val === 'string' && val.includes('oklch')) {
              return 'rgba(0, 0, 0, 0)';
            }
            return val;
          }
        });
      };

      const opt = {
        margin:       isIDCard ? 0 : 10,
        filename:     filename,
        image:        { type: 'jpeg' as const, quality: 1 },
        pagebreak:    isIDCard ? { mode: ['avoid-all'] } : { mode: ['css', 'legacy'] },
        html2canvas:  { 
          scale: isMobile ? 3 : 4, 
          useCORS: true, 
          logging: false, 
          windowWidth: isIDCard ? 324 : 1024,
          windowHeight: isIDCard ? 432 : undefined,
          width: isIDCard ? 324 : undefined,
          height: isIDCard ? 432 : undefined
        },
        jsPDF:        isIDCard ? { unit: 'mm' as const, format: [9, 12] as [number, number], orientation: 'portrait' as const } : { unit: 'mm' as const, format: 'a4', orientation: 'portrait' as const }
      };

      html2pdf().set(opt).from(element).save().then(() => {
        window.getComputedStyle = originalGetComputedStyle;
        document.body.removeChild(iframe);
      }).catch((err: any) => {
        window.getComputedStyle = originalGetComputedStyle;
        console.error("PDF generation failed:", err);
        document.body.removeChild(iframe);
      });
    }, 1000);
  } else {
    // Native print dialog for desktop general reports
    const iframe = document.createElement('iframe');
    iframe.style.position = 'absolute';
    iframe.style.width = '0';
    iframe.style.height = '0';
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

    doc.title = filename.replace('.pdf', '');

    setTimeout(() => {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
      
      setTimeout(() => {
        document.body.removeChild(iframe);
      }, 1000);
    }, 500);
  }
};

function escPdfHtml(value: string | number | undefined | null): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface StatementBranding {
  name: string;
  motto?: string;
  logo?: string;
  phone?: string;
  email?: string;
  address?: string;
  themeColor?: string;
  currency: string;
  standardFeeAmount: number;
}

export interface StatementTransactionRow {
  date: string;
  termOrMonth: string;
  receiptNumber?: string;
  paymentMethod?: string;
  expectedAmount?: number;
  amount: number;
  status: string;
  reversalStatus?: string;
  verificationStatus?: string;
}

export function buildStudentFeeStatementHtml(params: {
  studentName: string;
  studentCode?: string;
  className?: string;
  branding: StatementBranding;
  transactions: StatementTransactionRow[];
}): string {
  const { studentName, studentCode, className, branding, transactions } = params;
  const theme = branding.themeColor || '#0056b3';
  const activeRows = transactions.filter((t) => t.reversalStatus !== 'Reversed');
  const totalPaid = activeRows
    .filter((t) => t.status === 'Paid' || t.status === 'Partial')
    .reduce((sum, t) => sum + Number(t.amount || 0), 0);
  const totalExpected = activeRows.reduce(
    (sum, t) => sum + Number(t.expectedAmount ?? branding.standardFeeAmount ?? 0),
    0
  ) || branding.standardFeeAmount;
  const balance = Math.max(0, totalExpected - totalPaid);

  return `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8" />
        <title>${escPdfHtml(studentName)} — Fee Statement</title>
        <style>
          body { font-family: system-ui, -apple-system, sans-serif; color: #0f172a; margin: 0; padding: 28px; background: #fff; }
          .shell { max-width: 780px; margin: 0 auto; border: 2px solid ${escPdfHtml(theme)}; border-radius: 12px; overflow: hidden; }
          .header { background: ${escPdfHtml(theme)}; color: #fff; padding: 20px 24px; display: flex; align-items: center; gap: 16px; }
          .header img { width: 58px; height: 58px; border-radius: 10px; background: #fff; object-fit: contain; padding: 4px; }
          .header h1 { margin: 0; font-size: 20px; font-weight: 800; }
          .header p { margin: 2px 0 0 0; font-size: 12px; opacity: 0.92; }
          .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 20px; padding: 18px 24px; background: #f8fafc; border-bottom: 1px solid #e2e8f0; font-size: 12.5px; }
          .meta label { display: block; font-size: 10px; text-transform: uppercase; color: #64748b; font-weight: 700; }
          .meta strong { color: #0f172a; }
          table { width: 100%; border-collapse: collapse; font-size: 12px; }
          th, td { padding: 9px 12px; border-bottom: 1px solid #e2e8f0; text-align: left; }
          th { background: #f1f5f9; font-size: 10.5px; text-transform: uppercase; color: #475569; }
          .right { text-align: right; }
          .totals { padding: 16px 24px; background: #f8fafc; display: flex; justify-content: flex-end; gap: 28px; font-size: 13px; border-top: 2px solid #cbd5e1; }
          .footer { padding: 12px 24px; text-align: center; font-size: 11px; color: #64748b; border-top: 1px solid #e2e8f0; }
        </style>
      </head>
      <body>
        <div class="shell">
          <div class="header">
            ${branding.logo ? `<img src="${escPdfHtml(branding.logo)}" alt="Logo" />` : ''}
            <div>
              <h1>${escPdfHtml(branding.name)} — Official Fee Statement</h1>
              <p>${escPdfHtml([branding.address, branding.phone, branding.email].filter(Boolean).join(' | '))}</p>
            </div>
          </div>
          <div class="meta">
            <div><label>Student</label><strong>${escPdfHtml(studentName)}</strong></div>
            <div><label>Student Code / ID</label><strong>${escPdfHtml(studentCode || 'N/A')}</strong></div>
            <div><label>Class</label><strong>${escPdfHtml(className || 'Assigned Class')}</strong></div>
            <div><label>Statement Date</label><strong>${escPdfHtml(new Date().toLocaleDateString())}</strong></div>
          </div>
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Period</th>
                <th>Method</th>
                <th>Receipt No.</th>
                <th>Status</th>
                <th class="right">Paid (${escPdfHtml(branding.currency)})</th>
              </tr>
            </thead>
            <tbody>
              ${
                transactions.length === 0
                  ? `<tr><td colspan="6" style="text-align:center;color:#64748b;padding:24px;">No fee transactions recorded yet.</td></tr>`
                  : transactions
                      .map(
                        (t) => `
                  <tr ${t.reversalStatus === 'Reversed' ? 'style="opacity:0.55;text-decoration:line-through"' : ''}>
                    <td>${escPdfHtml(new Date(t.date).toLocaleDateString())}</td>
                    <td>${escPdfHtml(t.termOrMonth)}</td>
                    <td>${escPdfHtml(t.paymentMethod || 'Cash')}</td>
                    <td>${escPdfHtml(t.receiptNumber || 'Unpaid')}</td>
                    <td>${escPdfHtml(t.reversalStatus === 'Reversed' ? 'REVERSED' : `${t.status}${t.verificationStatus === 'Unverified' ? ' (Unverified)' : ''}`)}</td>
                    <td class="right">${Number(t.amount || 0).toFixed(2)}</td>
                  </tr>`
                      )
                      .join('')
              }
            </tbody>
          </table>
          <div class="totals">
            <div>Total Expected: <strong>${escPdfHtml(branding.currency)} ${totalExpected.toFixed(2)}</strong></div>
            <div>Total Paid: <strong style="color:#059669">${escPdfHtml(branding.currency)} ${totalPaid.toFixed(2)}</strong></div>
            <div>Balance Due: <strong style="color:${balance > 0 ? '#dc2626' : '#059669'}">${escPdfHtml(branding.currency)} ${balance.toFixed(2)}</strong></div>
          </div>
          <div class="footer">
            Generated by ${escPdfHtml(branding.name)} &bull; ${escPdfHtml(new Date().toLocaleString())}
          </div>
        </div>
      </body>
    </html>
  `;
}

export function saveHtmlAsPdfFile(htmlString: string, filename: string): void {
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
    const el = (doc.querySelector('.shell, .receipt-shell') as HTMLElement) || doc.body;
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
  }, 300);
}

export function buildWhatsAppShareUrl(message: string, phoneNumber?: string): string {
  const cleanPhone = (phoneNumber || '').replace(/[^\d]/g, '');
  const encoded = encodeURIComponent(message);
  return cleanPhone ? `https://wa.me/${cleanPhone}?text=${encoded}` : `https://wa.me/?text=${encoded}`;
}

export function buildFeeReceiptHtml(params: {
  studentName: string;
  studentCode?: string;
  className?: string;
  branding: StatementBranding;
  transaction: StatementTransactionRow & {
    officialReceiptNumber?: string;
    provisionalReceiptNumber?: string;
    paymentReference?: string;
    verifiedBy?: string;
    approvalReason?: string;
    recordedBy?: string;
  };
}): string {
  const { studentName, studentCode, className, branding, transaction } = params;
  const theme = branding.themeColor || '#0056b3';
  const expected = transaction.expectedAmount ?? branding.standardFeeAmount ?? 0;
  const paid = Number(transaction.amount || 0);
  const balance = Math.max(0, expected - paid);
  const isReversed = transaction.reversalStatus === 'Reversed';
  const receiptNo =
    transaction.officialReceiptNumber ||
    transaction.receiptNumber ||
    transaction.provisionalReceiptNumber ||
    'PENDING';

  return `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8" />
        <title>Receipt ${escPdfHtml(receiptNo)}</title>
        <style>
          body { font-family: system-ui, -apple-system, sans-serif; color: #0f172a; margin: 0; padding: 28px; background: #fff; }
          .receipt-shell { max-width: 680px; margin: 0 auto; border: 2px solid ${escPdfHtml(theme)}; border-radius: 12px; overflow: hidden; }
          .header { background: ${escPdfHtml(theme)}; color: #fff; padding: 20px 24px; display: flex; align-items: center; gap: 16px; }
          .header img { width: 54px; height: 54px; border-radius: 10px; background: #fff; object-fit: contain; padding: 4px; }
          .header h1 { margin: 0; font-size: 19px; font-weight: 800; }
          .header p { margin: 3px 0 0; font-size: 12px; opacity: 0.9; }
          .band { display: flex; justify-content: space-between; align-items: center; padding: 14px 24px; background: #f8fafc; border-bottom: 1px solid #e2e8f0; font-size: 12.5px; }
          .badge { padding: 4px 10px; border-radius: 999px; font-weight: 800; font-size: 11px; background: ${isReversed ? '#fee2e2' : '#dcfce7'}; color: ${isReversed ? '#b91c1c' : '#166534'}; }
          .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px 20px; padding: 18px 24px; font-size: 12.5px; }
          .grid label { display: block; font-size: 10px; text-transform: uppercase; color: #64748b; font-weight: 700; }
          .amount-box { margin: 0 24px 18px; padding: 14px 18px; border-radius: 10px; background: #f1f5f9; display: flex; justify-content: space-between; align-items: center; font-size: 14px; }
          .footer { padding: 12px 24px; border-top: 1px solid #e2e8f0; font-size: 11px; color: #64748b; text-align: center; }
        </style>
      </head>
      <body>
        <div class="receipt-shell">
          <div class="header">
            ${branding.logo ? `<img src="${escPdfHtml(branding.logo)}" alt="Logo" />` : ''}
            <div>
              <h1>${escPdfHtml(branding.name)} — Fee Receipt</h1>
              <p>${escPdfHtml([branding.address, branding.phone, branding.email].filter(Boolean).join(' | '))}</p>
            </div>
          </div>
          <div class="band">
            <div>Receipt No: <strong>${escPdfHtml(receiptNo)}</strong></div>
            <span class="badge">${escPdfHtml(isReversed ? 'REVERSED' : transaction.status.toUpperCase())}</span>
          </div>
          <div class="grid">
            <div><label>Student</label><strong>${escPdfHtml(studentName)}</strong></div>
            <div><label>Student ID</label><strong>${escPdfHtml(studentCode || 'N/A')}</strong></div>
            <div><label>Class</label><strong>${escPdfHtml(className || 'Assigned Class')}</strong></div>
            <div><label>Date</label><strong>${escPdfHtml(new Date(transaction.date).toLocaleDateString())}</strong></div>
            <div><label>Period / Term</label><strong>${escPdfHtml(transaction.termOrMonth)}</strong></div>
            <div><label>Method &amp; Ref</label><strong>${escPdfHtml(transaction.paymentMethod || 'Cash')}${transaction.paymentReference ? ` (${escPdfHtml(transaction.paymentReference)})` : ''}</strong></div>
            <div><label>Verification</label><strong>${escPdfHtml(transaction.verificationStatus || 'Pending')}</strong></div>
            <div><label>Recorded / Verified By</label><strong>${escPdfHtml(transaction.verifiedBy || transaction.recordedBy || 'Bursar')}</strong></div>
          </div>
          <div class="amount-box">
            <div>Amount Paid: <strong style="color:#059669">${escPdfHtml(branding.currency)} ${paid.toFixed(2)}</strong></div>
            <div>Expected: <strong>${escPdfHtml(branding.currency)} ${expected.toFixed(2)}</strong></div>
            <div>Balance: <strong style="color:${balance > 0 ? '#dc2626' : '#059669'}">${escPdfHtml(branding.currency)} ${balance.toFixed(2)}</strong></div>
          </div>
          <div class="footer">
            ${transaction.approvalReason ? `Note: ${escPdfHtml(transaction.approvalReason)} &bull; ` : ''}Generated by ${escPdfHtml(branding.name)}
          </div>
        </div>
      </body>
    </html>
  `;
}

