import nodemailer from 'nodemailer';
import { isSafeHttpsUrl } from '../bot/flow.js';
import { logger } from '../config/logger.js';

const MAX_CV_FETCH_BYTES = 5 * 1024 * 1024;
const CV_FETCH_TIMEOUT_MS = 10_000;
const BRIDGE_TIMEOUT_MS = 20_000;

let transporter = null;
let smtpUser = '';
let bridgeConfig = null;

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

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function configureMailer(smtpConfig, gmailBridgeConfig) {
  bridgeConfig = null;
  transporter = null;
  smtpUser = '';

  if (gmailBridgeConfig?.url && gmailBridgeConfig?.secret) {
    let parsed;
    try {
      parsed = new URL(gmailBridgeConfig.url);
    } catch {
      throw new Error('GMAIL_BRIDGE_URL must be a valid https:// URL.');
    }
    if (parsed.protocol !== 'https:') {
      throw new Error('GMAIL_BRIDGE_URL must use https://.');
    }
    bridgeConfig = {
      url: gmailBridgeConfig.url.trim(),
      secret: gmailBridgeConfig.secret,
    };
    logger.info('Configured Google Apps Script HTTPS email bridge (port 443)');
    return true;
  }

  if (!smtpConfig?.user || !smtpConfig?.pass) {
    logger.warn('Neither GMAIL_BRIDGE_URL/SECRET nor SMTP_USER/SMTP_PASS is set. Email sending is disabled.');
    return false;
  }

  const port = Number(smtpConfig.port) || 465;
  transporter = nodemailer.createTransport({
    host: smtpConfig.host || 'smtp.gmail.com',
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
  return Boolean(bridgeConfig || (transporter && smtpUser));
}

async function fetchCvAttachment(candidate, cid) {
  if (!isSafeHttpsUrl(candidate.cvImageUrl)) return null;
  try {
    const res = await fetch(candidate.cvImageUrl.trim(), {
      signal: AbortSignal.timeout(CV_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > MAX_CV_FETCH_BYTES) return null;

    const arrayBuf = await res.arrayBuffer();
    if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > MAX_CV_FETCH_BYTES) return null;

    const contentType = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
    const ext = contentType === 'image/png' ? 'png' : contentType === 'image/webp' ? 'webp' : 'jpg';
    const safeId = String(candidate.candidateId || 'cv').replace(/[^A-Za-z0-9_-]/g, '');

    return {
      filename: `${safeId}-CV.${ext}`,
      content: Buffer.from(arrayBuf),
      contentType,
      cid,
    };
  } catch (err) {
    logger.warn({ err: err.message, candidateId: candidate.candidateId }, 'Could not fetch CV attachment; using URL fallback');
    return null;
  }
}

export function buildCandidateEmailContent({
  candidates,
  groupName = '',
  includeInterviewSlots = false,
  preferredInterviewSlot = '',
  attachmentCids = new Map(),
}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const idLabel = list.map((c) => c.candidateId).join(', ');
  const subject = includeInterviewSlots
    ? `EdgeExa Profile & Interview Request: ${idLabel}`
    : `EdgeExa Candidate Profile & CV: ${idLabel}`;

  const slotText = includeInterviewSlots ? String(preferredInterviewSlot || '').trim() : '';

  const textParts = [
    'Hello,',
    '',
    `Please find the requested candidate profile${list.length > 1 ? 's' : ''} and CV${list.length > 1 ? 's' : ''} from EdgeExa.`,
    groupName ? `Source Group: ${groupName}` : '',
    '',
  ].filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''));

  for (const c of list) {
    textParts.push(
      `--- ${c.candidateId} — ${c.name} ---`,
      `Specialty: ${c.title || c.roleLabel || 'ServiceNow Specialist'}`,
      `Modules: ${(c.modules || []).join(', ') || 'N/A'}`,
      `Experience: ${c.serviceNowExperience || `${c.experienceYearsMin ?? 0}+ Years`}`,
      `Availability: ${c.availability || 'On request'}`,
      `Location: ${c.location || 'Remote'} | Shift: ${c.workShift || 'Flexible'}`,
      c.certifications?.length ? `Certifications: ${c.certifications.join(', ')}` : '',
      c.summary ? `Summary: ${c.summary}` : '',
      c.cvImageUrl ? `CV Link: ${c.cvImageUrl}` : 'CV: Our representative will share the file shortly.',
      '',
    );
  }

  if (includeInterviewSlots && slotText) {
    textParts.push(
      'Requested Interview Slot (provided by requester):',
      slotText,
      'Our team will confirm the slot and send a calendar invite on this thread.',
      '',
    );
  }

  textParts.push('Best regards,', 'EdgeExa Team');

  const candidateHtmlBlocks = list
    .map((c) => {
      const cid = attachmentCids.get(String(c.candidateId).toUpperCase());
      const cvBlock = cid
        ? `<div style="margin-top:12px;"><img src="cid:${escapeHtml(cid)}" alt="${escapeHtml(c.candidateId)} CV" style="max-width:100%;height:auto;border:1px solid #d0d7de;border-radius:8px;" /></div>`
        : isSafeHttpsUrl(c.cvImageUrl)
          ? `<p style="margin:10px 0 0;"><a href="${escapeHtml(c.cvImageUrl)}">View CV Image</a></p>`
          : '<p style="margin:10px 0 0;color:#666;">Our representative will share the CV file shortly.</p>';

      return `
        <div style="border:1px solid #d0d7de;border-radius:10px;padding:16px;margin:16px 0;background:#ffffff;">
          <h3 style="margin:0 0 8px;color:#0b141a;">${escapeHtml(c.candidateId)} — ${escapeHtml(c.name)}</h3>
          <p style="margin:4px 0;"><strong>Specialty:</strong> ${escapeHtml(c.title || c.roleLabel || 'ServiceNow Specialist')}</p>
          <p style="margin:4px 0;"><strong>Modules:</strong> ${escapeHtml((c.modules || []).join(', ') || 'N/A')}</p>
          <p style="margin:4px 0;"><strong>Experience:</strong> ${escapeHtml(c.serviceNowExperience || `${c.experienceYearsMin ?? 0}+ Years`)} &nbsp;|&nbsp; <strong>Availability:</strong> ${escapeHtml(c.availability || 'On request')}</p>
          <p style="margin:4px 0;"><strong>Location:</strong> ${escapeHtml(c.location || 'Remote')} &nbsp;|&nbsp; <strong>Shift:</strong> ${escapeHtml(c.workShift || 'Flexible')}</p>
          ${c.certifications?.length ? `<p style="margin:4px 0;"><strong>Certifications:</strong> ${escapeHtml(c.certifications.join(', '))}</p>` : ''}
          ${c.summary ? `<p style="margin:8px 0 0;color:#333;">${escapeHtml(c.summary)}</p>` : ''}
          ${cvBlock}
        </div>`;
    })
    .join('\n');

  const slotHtml =
    includeInterviewSlots && slotText
      ? `
        <div style="border-left:4px solid #00a884;background:#eefaf6;padding:14px 16px;border-radius:6px;margin:18px 0;">
          <h3 style="margin:0 0 8px;color:#0b4d3e;">Requested Interview Slot</h3>
          <p style="margin:0;white-space:pre-line;color:#1b2a2f;">${escapeHtml(slotText)}</p>
          <p style="margin:8px 0 0;font-size:13px;color:#4a5c63;">Our team will confirm this slot and share a calendar invite on this thread.</p>
        </div>`
      : '';

  const html = `
    <div style="font-family:Arial,sans-serif;color:#111b21;max-width:680px;margin:0 auto;line-height:1.5;">
      <h2 style="margin:0 0 8px;color:#007a5e;">EdgeExa — Candidate Profile${list.length > 1 ? 's' : ''}</h2>
      <p style="margin:0 0 12px;">Please find the requested employee details and CV${list.length > 1 ? 's' : ''} below.</p>
      ${groupName ? `<p style="margin:0 0 12px;font-size:13px;color:#555;">Group: <strong>${escapeHtml(groupName)}</strong></p>` : ''}
      ${candidateHtmlBlocks}
      ${slotHtml}
      <p style="margin:20px 0 0;color:#444;">Best regards,<br/><strong>EdgeExa Team</strong></p>
    </div>`;

  return {
    subject,
    text: textParts.filter(Boolean).join('\n'),
    html,
  };
}

/**
 * Sends candidate details, CV attachment(s), and the user's preferred interview slot.
 */
export async function sendCandidateProfileEmail({
  to,
  ccEmails = [],
  candidates = [],
  groupName = '',
  includeInterviewSlots = false,
  preferredInterviewSlot = '',
}) {
  if (!isMailerConfigured()) {
    return { status: 'NOT_CONFIGURED', error: 'SMTP_USER / SMTP_PASS not configured' };
  }
  const cleanTo = String(to ?? '').trim().toLowerCase();
  if (!isValidEmail(cleanTo)) {
    return { status: 'FAILED', error: 'Invalid recipient email address' };
  }

  const ccList = sanitizeEmailList(ccEmails).filter((email) => email !== cleanTo);

  const attachments = [];
  const attachmentCids = new Map();
  for (const c of candidates) {
    const cid = `${String(c.candidateId || 'cv').toLowerCase().replace(/[^a-z0-9]/g, '')}@edgeexa`;
    const att = await fetchCvAttachment(c, cid);
    if (att) {
      attachments.push(att);
      if (!bridgeConfig) {
        attachmentCids.set(String(c.candidateId).toUpperCase(), cid);
      }
    }
  }

  const { subject, text, html } = buildCandidateEmailContent({
    candidates,
    groupName,
    includeInterviewSlots,
    preferredInterviewSlot,
    attachmentCids,
  });

  if (bridgeConfig) {
    try {
      const res = await fetch(bridgeConfig.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(BRIDGE_TIMEOUT_MS),
        body: JSON.stringify({
          secret: bridgeConfig.secret,
          to: cleanTo,
          cc: ccList,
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
        throw new Error(`Unexpected response from email bridge (HTTP ${res.status})`);
      }
      if (!res.ok || payload?.ok !== true) {
        throw new Error(payload?.error || `Email bridge failed (HTTP ${res.status})`);
      }
      logger.info({ to: cleanTo, ccCount: ccList.length, via: 'apps-script' }, 'Sent candidate email');
      return { status: 'SENT', ccEmails: ccList };
    } catch (err) {
      logger.error({ err: err.message, to: cleanTo, via: 'apps-script' }, 'Failed to send candidate email');
      return { status: 'FAILED', error: err.message, ccEmails: ccList };
    }
  }

  try {
    const info = await transporter.sendMail({
      from: smtpUser,
      to: cleanTo,
      cc: ccList.length > 0 ? ccList : undefined,
      subject,
      text,
      html,
      attachments,
    });
    logger.info({ to: cleanTo, ccCount: ccList.length, messageId: info.messageId, via: 'smtp' }, 'Sent candidate email');
    return { status: 'SENT', messageId: info.messageId, ccEmails: ccList };
  } catch (err) {
    logger.error({ err: err.message, to: cleanTo, via: 'smtp' }, 'Failed to send candidate email');
    return { status: 'FAILED', error: err.message, ccEmails: ccList };
  }
}
