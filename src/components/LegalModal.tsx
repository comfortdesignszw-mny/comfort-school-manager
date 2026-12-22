import { X, ShieldCheck, FileText, Scale } from 'lucide-react';

export type LegalDocType = 'terms' | 'privacy';

interface LegalModalProps {
  docType: LegalDocType;
  onClose: () => void;
  onSwitch?: (docType: LegalDocType) => void;
}

export default function LegalModal({ docType, onClose, onSwitch }: LegalModalProps) {
  return (
    <div
      className="fixed inset-0 bg-black/60 backdrop-blur-xs z-[200] flex items-center justify-center p-3 sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="legal-modal-title"
    >
      <div
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden text-[#111111] dark:text-slate-100"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 p-5 sm:p-6 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shrink-0">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-primary dark:text-blue-400">
              {docType === 'terms' ? <FileText className="w-5 h-5" /> : <ShieldCheck className="w-5 h-5" />}
              <span className="text-xs font-extrabold uppercase tracking-wider">
                Comfort School Manager &bull; Legal
              </span>
            </div>
            <h2 id="legal-modal-title" className="text-xl sm:text-2xl font-black text-[#111111] dark:text-white">
              {docType === 'terms'
                ? 'Terms of Use'
                : 'Privacy Policy & Data Protection Notice'}
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Effective Date: 2026 &bull; Aligned with Zimbabwe’s Cyber and Data Protection Act [Chapter 12:07] &amp; SI 155 of 2024
            </p>
          </div>
          <button
            onClick={onClose}
            className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0"
            aria-label="Close legal document"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Switcher Tabs */}
        {onSwitch && (
          <div className="px-5 sm:px-6 pt-3 pb-0 flex gap-2 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shrink-0">
            <button
              type="button"
              onClick={() => onSwitch('terms')}
              className={`px-4 py-2.5 text-sm font-bold border-b-2 transition-colors cursor-pointer ${
                docType === 'terms'
                  ? 'border-primary text-primary dark:text-blue-400'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-[#111111] dark:hover:text-white'
              }`}
            >
              Terms of Use
            </button>
            <button
              type="button"
              onClick={() => onSwitch('privacy')}
              className={`px-4 py-2.5 text-sm font-bold border-b-2 transition-colors cursor-pointer ${
                docType === 'privacy'
                  ? 'border-primary text-primary dark:text-blue-400'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-[#111111] dark:hover:text-white'
              }`}
            >
              Privacy Policy (CDPA &amp; SI 155)
            </button>
          </div>
        )}

        {/* Scrollable Body */}
        <div className="p-5 sm:p-6 overflow-y-auto flex-1 space-y-6 text-sm leading-relaxed text-slate-800 dark:text-slate-200">
          {docType === 'terms' ? (
            <>
              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">1. Acceptance and Scope</h3>
                <p>
                  These Terms of Use govern your access to and use of <strong>Comfort School Manager</strong>, a multi-school administration platform used by schools, administrators, teachers, bursars, parents/guardians, and students. By signing in, registering a school, or using any feature of the platform, you agree to comply with these Terms and applicable laws of the Republic of Zimbabwe.
                </p>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">2. School Registration &amp; Approval</h3>
                <p>
                  Only an authorised school representative may register a new school. Newly registered schools remain in <strong>Pending</strong> status until reviewed and approved by the Platform Owner. Pending or suspended schools may not enrol pupil records or issue user accounts. The Platform Owner may reject or suspend a school account that provides false information, breaches privacy obligations, or compromises platform security.
                </p>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">3. User Accounts, Roles &amp; Security</h3>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li>There is no public sign-up for staff, students, or parents. Only authorised school administrators create user accounts and parent-to-child links.</li>
                  <li>Every user must keep their username, PIN, password, and recovery codes confidential and must never share credentials with another person.</li>
                  <li>Temporary PINs expire after 7 days and must be changed on first sign-in. Weak PINs (such as <code>123456</code> or <code>000000</code>) are prohibited.</li>
                  <li>Each user may access only records permitted by their assigned role and verified relationship within their own school. Attempting to access another school’s or another pupil’s records is strictly prohibited.</li>
                </ul>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">4. Fees, Payments &amp; Official Receipts</h3>
                <p>
                  Submitted EcoCash references, screenshots, or bank transfer slips remain <strong>Pending</strong> until checked against the school’s official statement and verified by the Bursar or authorised cashier. Only verified payments reduce a student’s fee balance. Verified payments may not be silently edited or deleted; corrections must be recorded as an audited reversal. Reusing payment references within a school is prohibited.
                </p>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">5. Academic Records, Noticeboard &amp; Acceptable Use</h3>
                <p>
                  Users must enter accurate and truthful information when recording attendance, marks, notices, and payment records. Only authorised staff (Teachers, Bursars, Head Teachers, and Tenant Admins) may publish or edit school notices. You must not upload unlawful, abusive, misleading, or malicious content, attempt to bypass access controls, inject scripts or formulas into exports, or disrupt platform operations.
                </p>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">6. Offline Work, Backups &amp; Availability</h3>
                <p>
                  Comfort School Manager supports offline-capable workflows on supported devices. Changes captured offline are stored locally until synced. Schools are responsible for maintaining regular backup exports and safeguarding shared devices by signing out after each session. While reasonable efforts are made to maintain reliable service, the platform is provided on an “as available” basis without uninterrupted uptime guarantees.
                </p>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">7. Data Protection &amp; Intellectual Property</h3>
                <p>
                  Each school retains ownership of its institutional and pupil records. The Comfort School Manager software, design, branding, and documentation remain the intellectual property of Comfort Designs. All personal information processed through the platform is handled in accordance with our <strong>Privacy Policy</strong> and Zimbabwe’s Cyber and Data Protection Act [Chapter 12:07] and SI 155 of 2024.
                </p>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">8. Limitation of Liability &amp; Termination</h3>
                <p>
                  To the maximum extent permitted by law, Comfort Designs and the Platform Owner are not liable for indirect losses arising from incorrect data entry by school staff, lost device backups, credential sharing, or third-party network failures. Access may be suspended or terminated for breaches of these Terms, non-compliance with data protection duties, or security risks.
                </p>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">9. Governing Law &amp; Updates</h3>
                <p>
                  These Terms are governed by the laws of the Republic of Zimbabwe. Any disputes shall be resolved under the jurisdiction of the courts of Zimbabwe. We may update these Terms from time to time; continued use after updates takes effect constitutes acceptance of the revised Terms.
                </p>
              </section>
            </>
          ) : (
            <>
              <div className="p-4 rounded-xl bg-blue-50 dark:bg-blue-500/10 border border-blue-200 dark:border-blue-500/25 flex items-start gap-3 text-xs sm:text-sm">
                <Scale className="w-5 h-5 text-primary dark:text-blue-400 shrink-0 mt-0.5" />
                <p className="text-slate-800 dark:text-slate-200">
                  <strong>Regulatory Context:</strong> This policy is designed around Zimbabwe’s <strong>Cyber and Data Protection Act [Chapter 12:07] (CDPA)</strong> and the <strong>Cyber and Data Protection (Licensing of Data Controllers and Appointment of Data Protection Officers) Regulations, 2024 (Statutory Instrument 155 of 2024)</strong>. It sets out operational safeguards and duties—it does <em>not</em> substitute for formal legal advice or POTRAZ licensing verification.
                </p>
              </div>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">1. Roles: Data Controller &amp; Data Processor</h3>
                <p>
                  Each registered school acts as the <strong>Data Controller</strong> for its pupils, parents/guardians, and staff records—determining what is collected and why. Comfort School Manager acts as the <strong>Data Processor</strong> (and platform operator), processing data solely to deliver school management functions under each school’s instructions.
                </p>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">2. Personal &amp; Children’s Data Minimisation</h3>
                <p>
                  In line with the CDPA [Chapter 12:07], schools must collect only the minimum personal information strictly needed for educational administration:
                </p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li><strong>Students (Children’s Data):</strong> Full name, admission number, date of birth, gender, class, subjects, attendance, academic marks, and optional passport photo.</li>
                  <li><strong>Parents / Guardians:</strong> Name, relationship, contact number/address for emergencies, linked student references, and submitted fee payment proofs.</li>
                  <li><strong>Staff:</strong> Full name, role/title, teaching assignments, and official contact details.</li>
                  <li><strong>Never Publicly Exposed:</strong> Other schools’ tenant details, emails, phone numbers, and pupil personal records are never displayed on public landing pages.</li>
                </ul>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">3. Consent for Children’s Data &amp; Photos</h3>
                <p>
                  Under the CDPA, processing personal data of a child requires verifiable <strong>prior written consent from a parent or legal guardian</strong> (except where strictly required by law or legitimate educational administration). Schools must record guardian consent before storing pupil photographs, publishing any school-facing media, or sharing data with third parties.
                </p>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">4. Strict Tenant Isolation &amp; Access Control</h3>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li><strong>Multi-School Separation:</strong> Every record is scoped to a single school (<code>school_id</code>). One school can never view, search, export, or infer another school’s data.</li>
                  <li><strong>Role-Based &amp; Relationship-Based Access:</strong> Parents see only their confirmed linked children; students see only their own records; teachers see assigned classes and subjects; bursars manage finance without private teaching notes.</li>
                  <li><strong>Noticeboard Governance:</strong> Every user in a school can read notices published for their school, while only Teachers, Bursars, Head Teachers, and Tenant Admins may create, edit, or delete notices.</li>
                  <li><strong>No Unauthorised Sharing:</strong> Personal information is never sold, rented, or shared with advertisers or unrelated third parties.</li>
                </ul>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">5. Security Safeguards &amp; Offline Devices</h3>
                <p>
                  Technical and organisational measures include tenant-scoped queries, role permission enforcement, audit logging of sensitive edits (fees, marks, attendance, users, and guardian links), PIN/password protection, and session expiry. On shared phones or computers, users must sign out after finishing so cached offline data is cleared safely.
                </p>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">6. Retention &amp; Secure Deletion</h3>
                <p>
                  Schools must retain student, attendance, academic, and financial records only for as long as legally and operationally required (for example, Ministry of Education and statutory tax/audit retention periods). Once retention periods expire, records should be securely exported if archived and permanently deleted.
                </p>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">7. Data Breach Notification (CDPA &amp; SI 155 of 2024)</h3>
                <p>
                  If a school or the platform operator suspects or detects a personal data breach (such as unauthorised access, lost unencrypted backups, or accidental disclosure):
                </p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li>Immediately contain the incident, revoke affected sessions/PINs, and preserve audit logs.</li>
                  <li>Notify the relevant Data Controller (school administration) and Data Protection Officer (DPO) without undue delay.</li>
                  <li>Report notifiable breaches to the <strong>Postal and Telecommunications Regulatory Authority of Zimbabwe (POTRAZ)</strong> within the statutory timeframe prescribed under the CDPA and SI 155 of 2024 (24 hours for initial notification to the Authority where required), and notify affected individuals where there is a high risk to their rights.</li>
                </ul>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">8. Rights of Data Subjects</h3>
                <p>
                  Parents/guardians, students (through guardians where minors), and staff have the right under Zimbabwe’s CDPA to:
                </p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li>Request confirmation and <strong>access</strong> to personal data held about them.</li>
                  <li>Request <strong>correction</strong> of inaccurate, outdated, or incomplete records.</li>
                  <li>Request <strong>deletion</strong> or restriction of processing where data is no longer lawfully required.</li>
                  <li><strong>Object</strong> to processing where permitted by law, and request a portable export of their records.</li>
                  <li>Lodge a complaint with the school’s DPO or with <strong>POTRAZ</strong>.</li>
                </ul>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">9. Legal Duties Under SI 155 of 2024 (Operator &amp; Schools)</h3>
                <p>To meet statutory obligations in Zimbabwe, both the platform operator and each participating school should independently complete:</p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li><strong>Data Controller Licensing:</strong> Register and maintain the applicable POTRAZ Data Controller licence tier under SI 155 of 2024 if processing thresholds apply.</li>
                  <li><strong>Appoint a Data Protection Officer (DPO):</strong> Designate a qualified DPO (or shared/external DPO where permitted) and notify POTRAZ as required.</li>
                  <li><strong>Written Processing Agreements:</strong> Maintain a signed Data Processing Agreement (DPA) between the school (Controller) and the platform operator (Processor).</li>
                  <li><strong>Consent &amp; Breach Registers:</strong> Keep documented guardian consent forms, records of processing activities (RoPA), staff confidentiality undertakings, and an incident/breach log.</li>
                </ul>
              </section>

              <section className="space-y-2">
                <h3 className="text-base font-black text-[#111111] dark:text-white">10. Cross-Border Processing &amp; Contact</h3>
                <p>
                  Where cloud hosting, backups, or optional connectors process data outside Zimbabwe, transfers must comply with Section 28 of the CDPA (adequate level of protection, standard contractual safeguards, or explicit consent). For privacy inquiries, access requests, or breach reports, contact your school’s appointed Data Protection Officer (via your school administration office).
                </p>
              </section>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 sm:p-5 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row justify-between items-center gap-3 shrink-0">
          <p className="text-xs text-slate-600 dark:text-slate-400 text-center sm:text-left">
            Last reviewed: 2026 &bull; Zimbabwe CDPA [Ch. 12:07] &amp; SI 155 of 2024
          </p>
          <button
            onClick={onClose}
            className="w-full sm:w-auto min-h-[44px] px-6 bg-primary text-white font-bold text-sm rounded-xl hover:opacity-95 transition-opacity cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
