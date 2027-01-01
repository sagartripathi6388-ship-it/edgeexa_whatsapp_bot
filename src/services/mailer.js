import nodemailer from 'nodemailer';
import { isSafeHttpsUrl } from '../bot/flow.js';
import { logger } from '../config/logger.js';
import {
  DEFAULT_MASK_POLICY,
  getSafeMaskedFilename,
  maskCandidateForMarket,
} from './candidateMasker.js';
import { DOCX_MIME_TYPE, PDF_MIME_TYPE, isDocxBuffer, isPdfBuffer } from './cvExtractor.js';
import { renderCandidateMaskedPdfBuffer } from './maskedCvPdf.js';

const MAX_CV_FETCH_BYTES = 10 * 1024 * 1024;
const MAX_FETCH_REDIRECTS = 3;
const CV_FETCH_TIMEOUT_MS = 12_000;
const RELAY_TIMEOUT_MS = 25_000;
const EDGEEXA_LOGO_URL =
  'https://res.cloudinary.com/o2u475xg/image/upload/v1798092546/edgeexa/brand/edgeexa-logo.png';

let transporter = null;
let smtpUser = '';
let relayConfig = null;

function formatMailError(err) {
  if (!err) return 'Unknown email error';
  if (err.message) return err.message;
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.map((e) => e?.message || e?.code || String(e)).join('; ');
  }
  return err.code || String(err);
}

export function isValidEmail(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 160) return false;
  if (/[\r\n]/.test(trimmed)) return false;
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(trimmed);
}

export function sanitizeEmailList(emails) {
  const unique = [];
  const seen = new Set();
  for (const raw of Array.isArray(emails) ? emails : []) {
    const clean = String(raw ?? '').trim().toLowerCase();
    if (!isValidEmail(clean) || seen.has(clean)) continue;
    seen.add(clean);
    unique.push(clean);
  }
  return unique;
}

/**
 * Resolves email recipients according to the Spokesperson routing rule:
 * - When a group has an active spokesperson: TO = spokesperson, CC = client + extra + group CC.
 * - Fallback (DM or unassigned group): TO = client, CC = extra + group CC.
 */
export function resolveEmailRecipients({
  clientEmail,
  spokespersonEmail = '',
  extraEmails = [],
  groupCcEmails = [],
}) {
  const cleanClient = String(clientEmail ?? '').trim().toLowerCase();
  const cleanSpokesperson = String(spokespersonEmail ?? '').trim().toLowerCase();
  const hasSpokesperson = isValidEmail(cleanSpokesperson);

  const to = hasSpokesperson ? cleanSpokesperson : cleanClient;
  const cc = sanitizeEmailList([
    ...(hasSpokesperson ? [cleanClient] : []),
    ...extraEmails,
    ...groupCcEmails,
  ]).filter((email) => email !== to);

  return {
    to,
    cc,
    usedFallback: !hasSpokesperson,
  };
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function configureMailer(smtpConfig, emailRelayConfig) {
  relayConfig = null;
  transporter = null;
  smtpUser = '';

  if (emailRelayConfig?.url && emailRelayConfig?.secret) {
    let parsed;
    try {
      parsed = new URL(emailRelayConfig.url);
    } catch {
      throw new Error('EMAIL_RELAY_URL must be a valid https:// URL.');
    }
    if (parsed.protocol !== 'https:') {
      throw new Error('EMAIL_RELAY_URL must use https://.');
    }
    relayConfig = {
      url: emailRelayConfig.url.trim(),
      secret: emailRelayConfig.secret,
    };
    logger.info('Configured Hostinger HTTPS email relay (port 443)');
    return true;
  }

  if (!smtpConfig?.user || !smtpConfig?.pass) {
    logger.warn('Neither EMAIL_RELAY_URL/EMAIL_RELAY_SECRET nor SMTP_USER/SMTP_PASS is set. Email sending is disabled.');
    return false;
  }

  const host = String(smtpConfig.host || 'smtp.hostinger.com').trim();
  const port = Number(smtpConfig.port) || 465;
  if (host.toLowerCase().includes('hostinger') && port === 443) {
    logger.warn(
      { host, port },
      'Hostinger SMTP does not support port 443. Use SMTP_PORT=465 (SSL/TLS) on an SMTP-capable host, or set EMAIL_RELAY_URL & EMAIL_RELAY_SECRET (HTTPS port 443) on Render Free.',
    );
  }
  transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    auth: {
      user: smtpConfig.user,
      pass: smtpConfig.pass,
    },
  });
  smtpUser = smtpConfig.user;
  return true;
}

export function isMailerConfigured() {
  return Boolean(relayConfig || (transporter && smtpUser));
}

async function fetchUrlBuffer(url, maxBytes) {
  let currentUrl = String(url || '').trim();
  let res = null;
  for (let hop = 0; hop <= MAX_FETCH_REDIRECTS; hop += 1) {
    if (!isSafeHttpsUrl(currentUrl)) {
      logger.warn({ url: currentUrl }, 'Blocked unsafe CV fetch target');
      return null;
    }
    res = await fetch(currentUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(CV_FETCH_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location || hop === MAX_FETCH_REDIRECTS) return null;
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    break;
  }
  if (!res || !res.ok) return null;
  const contentLength = Number(res.headers.get('content-length') || 0);
  if (contentLength > maxBytes) return null;
  const arrayBuf = await res.arrayBuffer();
  if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > maxBytes) return null;
  return {
    buffer: Buffer.from(arrayBuf),
    contentType: (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase(),
  };
}

function isDocxCandidate(candidate) {
  const name = String(candidate?.cvPdfFilename || '').toLowerCase();
  const url = String(candidate?.cvPdfUrl || '').toLowerCase();
  const mime = String(candidate?.cvMimeType || '').toLowerCase();
  return name.endsWith('.docx') || url.endsWith('.docx') || mime === DOCX_MIME_TYPE;
}

/**
 * Fetches the email CV attachment following strict privacy-first priority:
 * - If candidate is Market-masked (`_isMasked === true`):
 *   1) If an explicit custom `maskedCvPdfUrl` exists -> fetch it with a safe masked filename.
 *   2) Otherwise -> auto-generate a fresh zero-PII EdgeExa-branded Masked PDF (never leaks raw CV or image).
 * - Otherwise (internal/direct caller):
 *   1) If cvPdfUrl exists -> fetch full CV (PDF or DOCX) ONLY.
 *   2) Fallback -> fetch cvImageUrl image.
 */
async function fetchCvAttachment(candidate, cid, { policy = DEFAULT_MASK_POLICY } = {}) {
  const safeId = String(candidate.candidateId || 'cv').replace(/[^A-Za-z0-9_-]/g, '');

  if (isSafeHttpsUrl(candidate.cvPdfUrl)) {
    try {
      const fetched = await fetchUrlBuffer(candidate.cvPdfUrl.trim(), MAX_CV_FETCH_BYTES);
      if (fetched) {
        const looksPdf = fetched.contentType.includes('pdf') || isPdfBuffer(fetched.buffer);
        const looksDocx =
          fetched.contentType.includes('wordprocessingml') || isDocxBuffer(fetched.buffer);
        if (looksPdf || looksDocx) {
          const ext = looksDocx ? '.docx' : '.pdf';
          const contentType = looksDocx ? DOCX_MIME_TYPE : PDF_MIME_TYPE;
          const filename = candidate._isMasked
            ? getSafeMaskedFilename(candidate, policy, ext)
            : (() => {
                const rawName = String(candidate.cvPdfFilename || '').trim();
                return rawName &&
                  (rawName.toLowerCase().endsWith('.pdf') || rawName.toLowerCase().endsWith('.docx'))
                  ? rawName.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
                  : `${safeId}-CV${ext}`;
              })();
          return {
            kind: looksDocx ? 'docx' : 'pdf',
            filename,
            content: fetched.buffer,
            contentType,
          };
        }
      }
      logger.warn({ candidateId: candidate.candidateId }, 'cvPdfUrl did not return a valid PDF/DOCX');
    } catch (err) {
      logger.warn({ err: err.message, candidateId: candidate.candidateId }, 'Could not fetch full CV');
    }
    // Strict rule: when a full CV URL is configured, do not also attach the raw snapshot image.
    return null;
  }

  if (candidate._isMasked) {
    try {
      const pdfBuffer = await renderCandidateMaskedPdfBuffer(candidate, { policy });
      return {
        kind: 'pdf',
        filename: getSafeMaskedFilename(candidate, policy, '.pdf'),
        content: pdfBuffer,
        contentType: PDF_MIME_TYPE,
      };
    } catch (err) {
      logger.error(
        { err: err.message, candidateId: candidate.candidateId },
        'Failed to generate masked profile PDF attachment',
      );
      return null;
    }
  }

  if (!isSafeHttpsUrl(candidate.cvImageUrl)) return null;
  try {
    const fetched = await fetchUrlBuffer(candidate.cvImageUrl.trim(), MAX_CV_FETCH_BYTES);
    if (!fetched) return null;
    const contentType = fetched.contentType || 'image/jpeg';
    const ext = contentType === 'image/png' ? 'png' : contentType === 'image/webp' ? 'webp' : 'jpg';
    return {
      kind: 'image',
      filename: `${safeId}-CV.${ext}`,
      content: fetched.buffer,
      contentType,
      cid,
    };
  } catch (err) {
    logger.warn({ err: err.message, candidateId: candidate.candidateId }, 'Could not fetch CV image fallback');
    return null;
  }
}

function buildNotesEmailHtml(notes) {
  const cleanNotes = String(notes || '').trim();
  if (!cleanNotes) return '';
  return `
        <div style="border:1px solid #e2e2dc;border-radius:10px;padding:14px 18px;margin:14px 0;background:#fafaf8;">
          <h3 style="margin:0 0 6px;color:#212121;font-size:14px;">Specific Instructions / Additional Notes</h3>
          <p style="margin:0;white-space:pre-line;font-size:13px;color:#333333;line-height:1.5;">${escapeHtml(cleanNotes)}</p>
        </div>`;
}

export function buildCandidateEmailContent({
  candidates,
  includeInterviewSlots = false,
  preferredInterviewSlot = '',
  wantsCalendarInvite = null,
  specificInstructions = '',
  attachmentCids = new Map(),
  logoUrl = EDGEEXA_LOGO_URL,
}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const idLabel = list.map((c) => c.candidateId).join(', ');
  const subject = includeInterviewSlots
    ? `EdgeExa Profile & Interview Request: ${idLabel}`
    : `EdgeExa Candidate Profile & CV: ${idLabel}`;

  const slotText = includeInterviewSlots ? String(preferredInterviewSlot || '').trim() : '';
  const calendarLabel =
    typeof wantsCalendarInvite === 'boolean' ? (wantsCalendarInvite ? 'Yes' : 'No') : '';
  const notesText = String(specificInstructions || '').trim();

  const textParts = [
    'EdgeExa — Swiftly. Rightly.',
    '',
    'Hello,',
    '',
    `Please find the requested candidate profile${list.length > 1 ? 's' : ''} and CV(s) from EdgeExa.`,
    '',
  ].filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''));

  for (const c of list) {
    const hasPdf = isSafeHttpsUrl(c.cvPdfUrl);
    const cvFormatLabel = isDocxCandidate(c) ? 'DOCX' : 'PDF';
    textParts.push(
      `--- ${c.candidateId} — ${c.name} ---`,
      `Specialty: ${c.title || c.roleLabel || 'ServiceNow Specialist'}`,
      `Modules: ${(c.modules || []).join(', ') || 'N/A'}`,
      `Experience: ${c.serviceNowExperience || `${c.experienceYearsMin ?? 0}+ Years`}`,
      `Availability: ${c.availability || 'On request'}`,
      `Location: ${c.location || 'Remote'} | Shift: ${c.workShift || 'Flexible'}`,
      c.salaryRange ? `Salary Range: ${c.salaryRange}` : '',
      c.certifications?.length ? `Certifications: ${c.certifications.join(', ')}` : '',
      c.summary ? `Summary: ${c.summary}` : '',
      hasPdf
        ? `CV (${cvFormatLabel}): ${c.cvPdfUrl}`
        : c._isMasked
          ? `Masked Profile PDF: Attached (${c.cvPdfFilename || `${c.candidateId}-EdgeExa-Profile.pdf`})`
          : c.cvImageUrl
            ? `CV Link: ${c.cvImageUrl}`
            : 'CV: Our representative will share the file shortly.',
      '',
    );
  }

  if (includeInterviewSlots && (slotText || calendarLabel)) {
    textParts.push(
      slotText ? 'Preferred Interview Slots (provided by requester):' : '',
      slotText || '',
      calendarLabel ? `Calendar Invite Requested: ${calendarLabel}` : '',
      'Our team will confirm a slot and coordinate next steps on this thread.',
      '',
    );
  }
  if (notesText) {
    textParts.push('Specific Instructions / Additional Notes:', notesText, '');
  }

  textParts.push('Best regards,', 'EdgeExa Team', 'Swiftly. Rightly.');

  const safeLogoUrl = isSafeHttpsUrl(logoUrl) ? logoUrl : '';

  const candidateHtmlBlocks = list
    .map((c) => {
      const hasPdf = isSafeHttpsUrl(c.cvPdfUrl);
      const cvFormatLabel = isDocxCandidate(c) ? 'DOCX' : 'PDF';
      const cid = hasPdf ? null : attachmentCids.get(String(c.candidateId).toUpperCase());
      const expLabel = escapeHtml(c.serviceNowExperience || `${c.experienceYearsMin ?? 0}+ Years`);
      const cvBlock = hasPdf
        ? `<div style="margin-top:14px;"><a href="${escapeHtml(c.cvPdfUrl)}" style="display:inline-block;background:#212121;color:#ffe320;text-decoration:none;font-weight:700;font-size:13px;padding:9px 18px;border-radius:6px;">Download CV (${cvFormatLabel}) &rarr;</a></div>`
        : cid
          ? `<div style="margin-top:14px;"><img src="cid:${escapeHtml(cid)}" alt="${escapeHtml(c.candidateId)} CV" style="max-width:100%;height:auto;border:1px solid #e2e2dc;border-radius:8px;display:block;" /></div>`
          : isSafeHttpsUrl(c.cvImageUrl)
            ? `<div style="margin-top:14px;"><a href="${escapeHtml(c.cvImageUrl)}" style="display:inline-block;background:#212121;color:#ffe320;text-decoration:none;font-weight:700;font-size:13px;padding:9px 18px;border-radius:6px;">View CV &rarr;</a></div>`
            : c._isMasked
              ? `<p style="margin:12px 0 0;color:#475569;font-size:13px;"><strong>Attached:</strong> ${escapeHtml(c.cvPdfFilename || `${c.candidateId}-EdgeExa-Profile.pdf`)} (Masked EdgeExa Profile)</p>`
              : '<p style="margin:12px 0 0;color:#616161;font-size:13px;">Our representative will share the CV file shortly.</p>';

      return `
        <div style="border:1px solid #e2e2dc;border-radius:10px;padding:18px;margin:16px 0;background:#ffffff;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-bottom:10px;">
            <tr>
              <td valign="middle" style="padding-right:10px;">
                <span style="display:inline-block;background:#ffe320;color:#212121;font-weight:700;font-size:12px;padding:4px 10px;border-radius:6px;letter-spacing:0.3px;">${escapeHtml(c.candidateId)}</span>
                <span style="font-size:17px;font-weight:700;color:#212121;margin-left:8px;vertical-align:middle;">${escapeHtml(c.name)}</span>
              </td>
              <td valign="middle" align="right" style="white-space:nowrap;">
                <span style="display:inline-block;background:#212121;color:#ffe320;font-weight:700;font-size:12px;padding:4px 10px;border-radius:6px;">${expLabel}</span>
              </td>
            </tr>
          </table>
          <p style="margin:4px 0;font-size:14px;color:#333333;"><strong>Specialty:</strong> ${escapeHtml(c.title || c.roleLabel || 'ServiceNow Specialist')} &nbsp;|&nbsp; <strong>Availability:</strong> ${escapeHtml(c.availability || 'On request')}</p>
          <p style="margin:4px 0;font-size:14px;color:#333333;"><strong>Modules:</strong> ${escapeHtml((c.modules || []).join(', ') || 'N/A')}</p>
          <p style="margin:4px 0;font-size:14px;color:#333333;"><strong>Location:</strong> ${escapeHtml(c.location || 'Remote')} &nbsp;|&nbsp; <strong>Shift:</strong> ${escapeHtml(c.workShift || 'Flexible')}</p>
          ${c.salaryRange ? `<p style="margin:4px 0;font-size:14px;color:#333333;"><strong>Salary Range:</strong> ${escapeHtml(c.salaryRange)}</p>` : ''}
          ${c.certifications?.length ? `<p style="margin:4px 0;font-size:14px;color:#333333;"><strong>Certifications:</strong> ${escapeHtml(c.certifications.join(', '))}</p>` : ''}
          ${c.summary ? `<p style="margin:10px 0 0;font-size:14px;color:#4a4a4a;line-height:1.5;">${escapeHtml(c.summary)}</p>` : ''}
          ${cvBlock}
        </div>`;
    })
    .join('\n');

  const slotHtml =
    includeInterviewSlots && slotText
      ? `
        <div style="border-left:4px solid #ffe320;background:#fff8cc;padding:14px 16px;border-radius:6px;margin:18px 0;">
          <h3 style="margin:0 0 6px;color:#212121;font-size:15px;">Preferred Interview Slots</h3>
          <p style="margin:0;white-space:pre-line;color:#212121;font-size:14px;font-weight:600;">${escapeHtml(slotText)}</p>
          ${calendarLabel ? `<p style="margin:8px 0 0;font-size:13px;color:#212121;"><strong>Calendar Invite Requested:</strong> ${calendarLabel}</p>` : ''}
          <p style="margin:8px 0 0;font-size:13px;color:#4a4a4a;">Our team will confirm a slot and coordinate next steps on this thread.</p>
        </div>`
      : '';

  const headerLogoCell = safeLogoUrl
    ? `<td width="82" valign="middle" style="padding-right:14px;"><img src="${escapeHtml(safeLogoUrl)}" alt="EdgeExa" width="70" height="67" style="display:block;border:0;outline:none;text-decoration:none;" /></td>`
    : '';

  const html = `
    <div style="background:#f7f7f5;padding:20px 12px;font-family:Arial,Helvetica,sans-serif;color:#212121;">
      <div style="max-width:660px;margin:0 auto;background:#ffffff;border:1px solid #e2e2dc;border-radius:12px;overflow:hidden;">
        <div style="height:6px;background:#212121;"></div>
        <div style="height:4px;background:#ffe320;"></div>
        <div style="padding:20px 24px 16px;border-bottom:1px solid #e2e2dc;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
            <tr>
              ${headerLogoCell}
              <td valign="middle" style="border-left:4px solid #ffe320;padding-left:14px;">
                <h2 style="margin:0;font-size:22px;color:#212121;line-height:1.25;">Candidate Profile${list.length > 1 ? 's' : ''} &amp; CV(s)</h2>
                <p style="margin:4px 0 0;font-size:13px;color:#616161;">EdgeExa &bull; Swiftly. Rightly.</p>
              </td>
            </tr>
          </table>
        </div>
        <div style="padding:18px 24px 8px;">
          <p style="margin:0 0 12px;font-size:14px;color:#333333;line-height:1.5;">Hello,</p>
          <p style="margin:0 0 12px;font-size:14px;color:#333333;line-height:1.5;">Please find the requested candidate profile${list.length > 1 ? 's' : ''} and CV(s) below.</p>
          ${candidateHtmlBlocks}
          ${slotHtml}
          ${buildNotesEmailHtml(notesText)}
          <p style="margin:20px 0 16px;font-size:14px;color:#333333;line-height:1.5;">Best regards,<br/><strong>EdgeExa Team</strong></p>
        </div>
        <div style="background:#212121;padding:12px 24px;text-align:center;">
          <span style="color:#ffe320;font-weight:700;font-size:13px;">EdgeExa</span>
          <span style="color:#d4d4ce;font-size:12px;"> &nbsp;&bull;&nbsp; Swiftly. Rightly.</span>
        </div>
      </div>
    </div>`;

  return {
    subject,
    text: textParts.filter(Boolean).join('\n'),
    html,
  };
}

function sanitizeHeaderValue(value, maxLen = 180) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function formatRequirementLines(requirement) {
  const rows = [];
  if (requirement?.platform) rows.push(['Platform', String(requirement.platform).trim()]);
  if (Array.isArray(requirement?.modules) && requirement.modules.length > 0) {
    rows.push(['Modules', requirement.modules.join(', ')]);
  }
  if (requirement?.experienceMin !== null && requirement?.experienceMin !== undefined) {
    const exp =
      requirement.experienceMax !== null && requirement.experienceMax !== undefined
        ? `${requirement.experienceMin}–${requirement.experienceMax} years`
        : `${requirement.experienceMin}+ years`;
    rows.push(['Experience', exp]);
  }
  if (requirement?.role) rows.push(['Role', String(requirement.role).trim()]);
  if (requirement?.raw) rows.push(['Original Request', String(requirement.raw).trim()]);
  return rows;
}

export function buildRequirementEmailContent({
  requirement = {},
  requesterPhone = '',
  requesterName = '',
  groupName = '',
  specificInstructions = '',
  logoUrl = EDGEEXA_LOGO_URL,
}) {
  const rows = formatRequirementLines(requirement);
  const notesText = String(specificInstructions || '').trim();
  const summaryParts = rows
    .filter(([label]) => label !== 'Original Request')
    .map(([, val]) => val);
  const subjectSuffix = sanitizeHeaderValue(
    summaryParts.join(' | ') || requirement?.raw || 'Custom Requirement',
    100,
  );
  const subject = `EdgeExa Sourcing Requirement: ${subjectSuffix}`;

  const requesterRows = [];
  if (requesterName) requesterRows.push(['Requester', String(requesterName).trim()]);
  if (requesterPhone) requesterRows.push(['WhatsApp', String(requesterPhone).trim()]);
  if (groupName) requesterRows.push(['Group', String(groupName).trim()]);

  const textParts = [
    'EdgeExa — Swiftly. Rightly.',
    '',
    'Hello,',
    '',
    'All profiles currently listed on our bench are immediately available.',
    "We don't currently have an immediate match for the requirement below, so we're sharing it with our team to check upcoming availability and respond within 2 hours.",
    '',
    '--- Requirement Details ---',
    ...(rows.length > 0
      ? rows.map(([label, val]) => `${label}: ${val}`)
      : ['Details: N/A']),
    '',
  ];
  if (requesterRows.length > 0) {
    textParts.push(
      '--- Requester Details ---',
      ...requesterRows.map(([label, val]) => `${label}: ${val}`),
      '',
    );
  }
  if (notesText) {
    textParts.push('Specific Instructions / Additional Notes:', notesText, '');
  }
  textParts.push('Expected Revert Time: Within 2 hours', '', 'Best regards,', 'EdgeExa Team', 'Swiftly. Rightly.');

  const safeLogoUrl = isSafeHttpsUrl(logoUrl) ? logoUrl : '';
  const headerLogoCell = safeLogoUrl
    ? `<td width="82" valign="middle" style="padding-right:14px;"><img src="${escapeHtml(safeLogoUrl)}" alt="EdgeExa" width="70" height="67" style="display:block;border:0;outline:none;text-decoration:none;" /></td>`
    : '';

  const reqRowsHtml = (rows.length > 0 ? rows : [['Details', 'N/A']])
    .map(
      ([label, val]) =>
        `<p style="margin:6px 0;font-size:14px;color:#333333;"><strong>${escapeHtml(label)}:</strong> ${escapeHtml(val)}</p>`,
    )
    .join('\n');

  const requesterHtml =
    requesterRows.length > 0
      ? `
        <div style="border:1px solid #e2e2dc;border-radius:10px;padding:14px 18px;margin:14px 0;background:#fafaf8;">
          <h3 style="margin:0 0 8px;color:#212121;font-size:14px;">Requester Details</h3>
          ${requesterRows
            .map(
              ([label, val]) =>
                `<p style="margin:4px 0;font-size:13px;color:#333333;"><strong>${escapeHtml(label)}:</strong> ${escapeHtml(val)}</p>`,
            )
            .join('\n')}
        </div>`
      : '';

  const html = `
    <div style="background:#f7f7f5;padding:20px 12px;font-family:Arial,Helvetica,sans-serif;color:#212121;">
      <div style="max-width:660px;margin:0 auto;background:#ffffff;border:1px solid #e2e2dc;border-radius:12px;overflow:hidden;">
        <div style="height:6px;background:#212121;"></div>
        <div style="height:4px;background:#ffe320;"></div>
        <div style="padding:20px 24px 16px;border-bottom:1px solid #e2e2dc;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
            <tr>
              ${headerLogoCell}
              <td valign="middle" style="border-left:4px solid #ffe320;padding-left:14px;">
                <h2 style="margin:0;font-size:22px;color:#212121;line-height:1.25;">New Sourcing Requirement</h2>
                <p style="margin:4px 0 0;font-size:13px;color:#616161;">EdgeExa &bull; Swiftly. Rightly.</p>
              </td>
            </tr>
          </table>
        </div>
        <div style="padding:18px 24px 8px;">
          <p style="margin:0 0 12px;font-size:14px;color:#333333;line-height:1.5;">Hello,</p>
          <p style="margin:0 0 12px;font-size:14px;color:#333333;line-height:1.5;">All profiles currently listed on our bench are immediately available. We don&apos;t currently have an immediate match for the requirement below, so we&apos;re sharing it with our team to check upcoming availability.</p>
          <div style="border:1px solid #e2e2dc;border-radius:10px;padding:16px 18px;margin:14px 0;background:#ffffff;">
            <h3 style="margin:0 0 10px;color:#212121;font-size:15px;">Requirement Details</h3>
            ${reqRowsHtml}
          </div>
          ${requesterHtml}
          ${buildNotesEmailHtml(notesText)}
          <div style="border-left:4px solid #ffe320;background:#fff8cc;padding:12px 16px;border-radius:6px;margin:16px 0;">
            <p style="margin:0;color:#212121;font-size:14px;font-weight:600;">Expected Revert Time: Within 2 hours</p>
            <p style="margin:4px 0 0;color:#4a4a4a;font-size:13px;">Our team will review this requirement and revert with matching profiles or an update on this thread.</p>
          </div>
          <p style="margin:20px 0 16px;font-size:14px;color:#333333;line-height:1.5;">Best regards,<br/><strong>EdgeExa Team</strong></p>
        </div>
        <div style="background:#212121;padding:12px 24px;text-align:center;">
          <span style="color:#ffe320;font-weight:700;font-size:13px;">EdgeExa</span>
          <span style="color:#d4d4ce;font-size:12px;"> &nbsp;&bull;&nbsp; Swiftly. Rightly.</span>
        </div>
      </div>
    </div>`;

  return {
    subject,
    text: textParts.join('\n'),
    html,
  };
}

async function sendPreparedEmail({
  routed,
  subject,
  text,
  html,
  attachments = [],
  failedPdfIds = [],
  logLabel = 'Sent email',
}) {
  if (relayConfig) {
    try {
      const res = await fetch(relayConfig.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
        body: JSON.stringify({
          secret: relayConfig.secret,
          to: routed.to,
          cc: routed.cc,
          subject,
          text,
          html,
          attachments: attachments.map((a) => ({
            filename: a.filename,
            contentType: a.contentType,
            contentBase64: a.content.toString('base64'),
          })),
        }),
      });
      const rawBody = await res.text();
      let payload = {};
      try {
        payload = JSON.parse(rawBody);
      } catch {
        throw new Error(`Unexpected response from email relay (HTTP ${res.status})`);
      }
      if (!res.ok || payload?.ok !== true) {
        throw new Error(payload?.error || `Email relay failed (HTTP ${res.status})`);
      }
      logger.info(
        { to: routed.to, ccCount: routed.cc.length, attachmentCount: attachments.length, via: 'email-relay' },
        logLabel,
      );
      return { status: 'SENT', toEmails: [routed.to], ccEmails: routed.cc, failedPdfIds };
    } catch (err) {
      const errMsg = formatMailError(err);
      logger.error({ err: errMsg, to: routed.to, via: 'email-relay' }, `Failed: ${logLabel}`);
      return { status: 'FAILED', error: errMsg, toEmails: [routed.to], ccEmails: routed.cc, failedPdfIds };
    }
  }

  try {
    const info = await transporter.sendMail({
      from: smtpUser,
      to: routed.to,
      cc: routed.cc.length > 0 ? routed.cc : undefined,
      subject,
      text,
      html,
      attachments,
    });
    logger.info(
      { to: routed.to, ccCount: routed.cc.length, messageId: info.messageId, via: 'smtp' },
      logLabel,
    );
    return { status: 'SENT', messageId: info.messageId, toEmails: [routed.to], ccEmails: routed.cc, failedPdfIds };
  } catch (err) {
    const errMsg = formatMailError(err);
    logger.error({ err: errMsg, to: routed.to, via: 'smtp' }, `Failed: ${logLabel}`);
    return { status: 'FAILED', error: errMsg, toEmails: [routed.to], ccEmails: routed.cc, failedPdfIds };
  }
}

/**
 * Sends a no-match sourcing requirement over email using Spokesperson TO / Client CC routing.
 */
export async function sendRequirementEmail({
  to,
  spokespersonEmail = '',
  extraEmails = [],
  ccEmails = [],
  requirement = {},
  requesterPhone = '',
  requesterName = '',
  groupName = '',
  specificInstructions = '',
}) {
  if (!isMailerConfigured()) {
    return { status: 'NOT_CONFIGURED', error: 'Email relay / SMTP not configured' };
  }

  const routed = resolveEmailRecipients({
    clientEmail: to,
    spokespersonEmail,
    extraEmails,
    groupCcEmails: ccEmails,
  });

  if (!isValidEmail(routed.to)) {
    return { status: 'FAILED', error: 'Invalid recipient email address', toEmails: [], ccEmails: routed.cc };
  }
  if (routed.usedFallback && !spokespersonEmail) {
    logger.warn({ to: routed.to }, 'No active spokesperson assigned; falling back to clientEmail in TO');
  }

  const { subject, text, html } = buildRequirementEmailContent({
    requirement,
    requesterPhone,
    requesterName,
    groupName,
    specificInstructions,
  });

  return sendPreparedEmail({
    routed,
    subject,
    text,
    html,
    logLabel: 'Sent requirement email',
  });
}

/**
 * Sends Market-masked candidate details, masked PDF CV (custom upload or auto-generated
 * zero-PII EdgeExa PDF), preferred interview slots, and calendar invite preference
 * using Spokesperson TO / Client CC routing.
 */
export async function sendCandidateProfileEmail({
  to,
  spokespersonEmail = '',
  extraEmails = [],
  ccEmails = [],
  candidates = [],
  includeInterviewSlots = false,
  preferredInterviewSlot = '',
  wantsCalendarInvite = null,
  specificInstructions = '',
  marketMaskPolicy = null,
}) {
  if (!isMailerConfigured()) {
    return { status: 'NOT_CONFIGURED', error: 'Email relay / SMTP not configured' };
  }

  const routed = resolveEmailRecipients({
    clientEmail: to,
    spokespersonEmail,
    extraEmails,
    groupCcEmails: ccEmails,
  });

  if (!isValidEmail(routed.to)) {
    return { status: 'FAILED', error: 'Invalid recipient email address', toEmails: [], ccEmails: routed.cc };
  }
  if (routed.usedFallback && !spokespersonEmail) {
    logger.warn({ to: routed.to }, 'No active spokesperson assigned; falling back to clientEmail in TO');
  }

  const policy = marketMaskPolicy || DEFAULT_MASK_POLICY;
  const maskedCandidates = (Array.isArray(candidates) ? candidates : []).map((c) =>
    c?._isMasked ? c : maskCandidateForMarket(c, policy),
  );

  const attachments = [];
  const attachmentCids = new Map();
  const failedPdfIds = [];
  for (const c of maskedCandidates) {
    const cid = `${String(c.candidateId || 'cv').toLowerCase().replace(/[^a-z0-9]/g, '')}@edgeexa`;
    const att = await fetchCvAttachment(c, cid, { policy });
    if (att) {
      attachments.push(att);
      if (att.kind === 'image' && !relayConfig) {
        attachmentCids.set(String(c.candidateId).toUpperCase(), cid);
      }
    } else if (isSafeHttpsUrl(c.cvPdfUrl)) {
      failedPdfIds.push(String(c.candidateId).toUpperCase());
    }
  }

  const { subject, text, html } = buildCandidateEmailContent({
    candidates: maskedCandidates,
    includeInterviewSlots,
    preferredInterviewSlot,
    wantsCalendarInvite,
    specificInstructions,
    attachmentCids,
  });

  return sendPreparedEmail({
    routed,
    subject,
    text,
    html,
    attachments,
    failedPdfIds,
    logLabel: 'Sent candidate email',
  });
}

/**
 * Builds email content notifying the spokesperson / admin when an unknown WhatsApp DM
 * number submits a query requesting access.
 */
export function buildDmAccessRequestEmailContent({
  requesterPhone = '',
  requesterName = '',
  requesterEmail = '',
  queryText = '',
  logoUrl = EDGEEXA_LOGO_URL,
}) {
  const cleanPhone = String(requesterPhone || '').trim();
  const cleanName = String(requesterName || '').trim();
  const cleanEmail = String(requesterEmail || '').trim().toLowerCase();
  const cleanQuery = String(queryText || '').trim();
  const subjectSuffix = sanitizeHeaderValue(cleanName || cleanPhone || 'Unknown User', 80);
  const subject = `EdgeExa DM Access Request: ${subjectSuffix}`;

  const text = [
    'EdgeExa — Swiftly. Rightly.',
    '',
    'Hello,',
    '',
    'An unknown WhatsApp number has contacted the bot in DM and requested access.',
    'Review this request in the Admin Panel under "DM settings" to approve or block access.',
    '',
    '--- Requester Details ---',
    `WhatsApp: ${cleanPhone || 'Unknown'}`,
    ...(cleanName ? [`Name: ${cleanName}`] : []),
    ...(cleanEmail ? [`Email: ${cleanEmail}`] : []),
    '',
    '--- Query / Message ---',
    cleanQuery || '(No message provided)',
    '',
    'Best regards,',
    'EdgeExa Bot',
  ].join('\n');

  const safeLogoUrl = isSafeHttpsUrl(logoUrl) ? logoUrl : '';
  const headerLogoCell = safeLogoUrl
    ? `<td width="82" valign="middle" style="padding-right:14px;"><img src="${escapeHtml(safeLogoUrl)}" alt="EdgeExa" width="70" height="67" style="display:block;border:0;outline:none;text-decoration:none;" /></td>`
    : '';

  const html = `
    <div style="background:#f7f7f5;padding:20px 12px;font-family:Arial,Helvetica,sans-serif;color:#212121;">
      <div style="max-width:660px;margin:0 auto;background:#ffffff;border:1px solid #e2e2dc;border-radius:12px;overflow:hidden;">
        <div style="height:6px;background:#212121;"></div>
        <div style="height:4px;background:#ffe320;"></div>
        <div style="padding:20px 24px 16px;border-bottom:1px solid #e2e2dc;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
            <tr>
              ${headerLogoCell}
              <td valign="middle" style="border-left:4px solid #ffe320;padding-left:14px;">
                <h2 style="margin:0;font-size:22px;color:#212121;line-height:1.25;">New DM Access Request</h2>
                <p style="margin:4px 0 0;font-size:13px;color:#616161;">EdgeExa &bull; Swiftly. Rightly.</p>
              </td>
            </tr>
          </table>
        </div>
        <div style="padding:18px 24px 8px;">
          <p style="margin:0 0 12px;font-size:14px;color:#333333;line-height:1.5;">An unknown WhatsApp number contacted the bot in DM. No menu or profiles were shared.</p>
          <div style="border:1px solid #e2e2dc;border-radius:10px;padding:14px 18px;margin:14px 0;background:#fafaf8;">
            <p style="margin:4px 0;font-size:13px;color:#333333;"><strong>WhatsApp:</strong> ${escapeHtml(cleanPhone || 'Unknown')}</p>
            ${cleanName ? `<p style="margin:4px 0;font-size:13px;color:#333333;"><strong>Name:</strong> ${escapeHtml(cleanName)}</p>` : ''}
            ${cleanEmail ? `<p style="margin:4px 0;font-size:13px;color:#333333;"><strong>Email:</strong> ${escapeHtml(cleanEmail)}</p>` : ''}
          </div>
          <div style="border-left:4px solid #ffe320;background:#fff8cc;padding:12px 16px;border-radius:6px;margin:16px 0;">
            <h3 style="margin:0 0 6px;color:#212121;font-size:14px;">Query / Message</h3>
            <p style="margin:0;white-space:pre-line;color:#212121;font-size:14px;line-height:1.5;">${escapeHtml(cleanQuery || '(No message provided)')}</p>
          </div>
          <p style="margin:12px 0 18px;font-size:13px;color:#4a4a4a;">Open <strong>DM settings</strong> in the Admin Panel to approve or block this number.</p>
        </div>
        <div style="background:#212121;padding:12px 24px;text-align:center;">
          <span style="color:#ffe320;font-weight:700;font-size:13px;">EdgeExa</span>
          <span style="color:#d4d4ce;font-size:12px;"> &nbsp;&bull;&nbsp; Swiftly. Rightly.</span>
        </div>
      </div>
    </div>`;

  return { subject, text, html };
}

export async function sendDmAccessRequestEmail({
  to,
  ccEmails = [],
  requesterPhone = '',
  requesterName = '',
  requesterEmail = '',
  queryText = '',
}) {
  if (!isMailerConfigured()) {
    return { status: 'NOT_CONFIGURED', error: 'Email relay / SMTP not configured' };
  }
  const cleanTo = String(to || '').trim().toLowerCase();
  if (!isValidEmail(cleanTo)) {
    return { status: 'FAILED', error: 'No valid DM notification email configured', toEmails: [], ccEmails: [] };
  }
  const routed = {
    to: cleanTo,
    cc: sanitizeEmailList(ccEmails).filter((e) => e !== cleanTo),
  };
  const { subject, text, html } = buildDmAccessRequestEmailContent({
    requesterPhone,
    requesterName,
    requesterEmail,
    queryText,
  });
  return sendPreparedEmail({
    routed,
    subject,
    text,
    html,
    logLabel: 'Sent DM access request email',
  });
}

/**
 * Builds the branded 6-digit Email OTP verification template.
 */
export function buildOtpEmailContent({
  otp = '',
  expiresMinutes = 10,
  logoUrl = EDGEEXA_LOGO_URL,
}) {
  const cleanOtp = String(otp || '').replace(/\D+/g, '').slice(0, 6);
  const spacedOtp = cleanOtp.length === 6 ? `${cleanOtp.slice(0, 3)} ${cleanOtp.slice(3)}` : cleanOtp;
  const subject = `EdgeExa Verification Code: ${cleanOtp}`;

  const text = [
    'EdgeExa — Swiftly. Rightly.',
    '',
    'Hello,',
    '',
    `Your verification code is: ${cleanOtp}`,
    '',
    `This code expires in ${expiresMinutes} minutes. Please reply with this 6-digit code on WhatsApp to verify your email address.`,
    '',
    "If you didn't request this verification code, you can safely ignore this email.",
    '',
    'Best regards,',
    'EdgeExa Team',
    'Swiftly. Rightly.',
  ].join('\n');

  const safeLogoUrl = isSafeHttpsUrl(logoUrl) ? logoUrl : '';
  const headerLogoCell = safeLogoUrl
    ? `<td width="82" valign="middle" style="padding-right:14px;"><img src="${escapeHtml(safeLogoUrl)}" alt="EdgeExa" width="70" height="67" style="display:block;border:0;outline:none;text-decoration:none;" /></td>`
    : '';

  const html = `
    <div style="background:#f7f7f5;padding:20px 12px;font-family:Arial,Helvetica,sans-serif;color:#212121;">
      <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2e2dc;border-radius:12px;overflow:hidden;">
        <div style="height:6px;background:#212121;"></div>
        <div style="height:4px;background:#ffe320;"></div>
        <div style="padding:20px 24px 16px;border-bottom:1px solid #e2e2dc;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
            <tr>
              ${headerLogoCell}
              <td valign="middle" style="border-left:4px solid #ffe320;padding-left:14px;">
                <h2 style="margin:0;font-size:21px;color:#212121;line-height:1.25;">Email Verification Code</h2>
                <p style="margin:4px 0 0;font-size:13px;color:#616161;">EdgeExa &bull; Swiftly. Rightly.</p>
              </td>
            </tr>
          </table>
        </div>
        <div style="padding:22px 24px 16px;">
          <p style="margin:0 0 12px;font-size:14px;color:#333333;line-height:1.5;">Hello,</p>
          <p style="margin:0 0 16px;font-size:14px;color:#333333;line-height:1.5;">Use the verification code below to confirm this email address on WhatsApp:</p>
          <div style="background:#fff8cc;border:1px solid #e5d866;border-left:4px solid #ffe320;border-radius:8px;padding:18px;text-align:center;margin:16px 0;">
            <span style="font-family:'Courier New',Courier,monospace;font-size:32px;font-weight:700;letter-spacing:6px;color:#212121;">${escapeHtml(spacedOtp)}</span>
          </div>
          <p style="margin:14px 0 8px;font-size:13px;color:#333333;line-height:1.5;">This code expires in <strong>${escapeHtml(String(expiresMinutes))} minutes</strong>. Please do not share it with anyone else.</p>
          <p style="margin:8px 0 18px;font-size:12px;color:#616161;line-height:1.5;">If you didn't request this code, you can safely ignore this email.</p>
          <p style="margin:16px 0 4px;font-size:14px;color:#333333;line-height:1.5;">Best regards,<br/><strong>EdgeExa Team</strong></p>
        </div>
        <div style="background:#212121;padding:12px 24px;text-align:center;">
          <span style="color:#ffe320;font-weight:700;font-size:13px;">EdgeExa</span>
          <span style="color:#d4d4ce;font-size:12px;"> &nbsp;&bull;&nbsp; Swiftly. Rightly.</span>
        </div>
      </div>
    </div>`;

  return { subject, text, html };
}

export async function sendOtpEmail({ to, otp, expiresMinutes = 10 }) {
  if (!isMailerConfigured()) {
    return { status: 'NOT_CONFIGURED', error: 'Email relay / SMTP not configured' };
  }
  const cleanTo = String(to || '').trim().toLowerCase();
  if (!isValidEmail(cleanTo)) {
    return { status: 'FAILED', error: 'Invalid recipient email address', toEmails: [], ccEmails: [] };
  }
  const routed = { to: cleanTo, cc: [] };
  const { subject, text, html } = buildOtpEmailContent({ otp, expiresMinutes });
  return sendPreparedEmail({
    routed,
    subject,
    text,
    html,
    logLabel: 'Sent email OTP verification code',
  });
}
