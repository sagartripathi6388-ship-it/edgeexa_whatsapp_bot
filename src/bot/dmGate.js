/**
 * Pure DM access gating & multi-group selection helpers (zero DB / socket I/O).
 */
import { checkEmailSync } from '../services/emailValidator.js';
import { isValidEmail } from '../services/mailer.js';
import { extractEmails, matchesWakeWord } from './parser.js';

export const EMPTY_DM_ACCESS_DRAFT = Object.freeze({ name: '', email: '', query: '' });

const PERSONAL_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.co.in',
  'yahoo.in',
  'yahoo.co.uk',
  'ymail.com',
  'hotmail.com',
  'hotmail.co.in',
  'hotmail.co.uk',
  'outlook.com',
  'outlook.in',
  'live.com',
  'live.in',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'rediffmail.com',
  'proton.me',
  'protonmail.com',
  'aol.com',
  'gmx.com',
  'mail.com',
]);

const REQUIREMENT_HINT_RE =
  /\b(?:need|needs|looking|require|required|requirement|want|hire|hiring|developer|developers|dev|engineer|consultant|architect|admin|servicenow|ivanti|itsm|itom|itam|cmdb|hrsd|csm|secops|grc|spm|bench|profile|profiles|resource|resources|immediate|experience|years?|yrs?|access|support|project|inquiry|enquiry)\b/i;

const PURE_GREETING_RE = /^(?:hi+|hello+|hey+|hlo+|hy+|namaste|ok+|okay|yes|no|test|edgeexa|edgexa|bot|sir|madam|bro|ji|please|plz|thanks|thank\s+you)[\s!.,?]*$/i;

export function isWorkEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  if (!isValidEmail(clean)) return false;
  const domain = clean.split('@')[1] || '';
  if (!domain || !domain.includes('.')) return false;
  return !PERSONAL_EMAIL_DOMAINS.has(domain);
}

function isPureGreetingOrWake(value, wakeWords = ['edgeexa', 'edgexa']) {
  const clean = String(value || '').trim();
  if (!clean) return true;
  if (PURE_GREETING_RE.test(clean)) return true;
  if (matchesWakeWord(clean, wakeWords)) {
    const stripped = wakeWords.reduce(
      (acc, w) => acc.replace(new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), ''),
      clean,
    );
    const leftover = stripped.replace(/[\s!.,?@]+/g, ' ').trim();
    if (!leftover || PURE_GREETING_RE.test(leftover)) return true;
  }
  return false;
}

function cleanNameValue(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function isValidPersonName(value, wakeWords = ['edgeexa', 'edgexa']) {
  const clean = cleanNameValue(value);
  if (clean.length < 2 || clean.length > 120) return false;
  if (clean.includes('@')) return false;
  if (!/[\p{L}]/u.test(clean)) return false;
  if (isPureGreetingOrWake(clean, wakeWords)) return false;
  return true;
}

function looksLikePersonName(value, wakeWords = ['edgeexa', 'edgexa']) {
  const clean = cleanNameValue(value);
  if (!isValidPersonName(clean, wakeWords)) return false;
  if (clean.length > 60) return false;
  if (/\d/.test(clean)) return false;
  const words = clean.split(/\s+/);
  if (words.length > 5) return false;
  if (REQUIREMENT_HINT_RE.test(clean)) return false;
  return true;
}

function isValidQueryValue(value, wakeWords = ['edgeexa', 'edgexa']) {
  const clean = String(value || '').trim();
  if (clean.length < 4 || clean.length > 1000) return false;
  if (isPureGreetingOrWake(clean, wakeWords)) return false;
  return true;
}

/**
 * Parses Name, Professional Email ID, and Query from a single structured message
 * OR sequential replies while preserving already-collected draft fields.
 * All 3 fields are mandatory before a DM access request is submitted.
 */
export function parseDmAccessRequestInput(
  text,
  existing = EMPTY_DM_ACCESS_DRAFT,
  { wakeWords = ['edgeexa', 'edgexa'] } = {},
) {
  const draft = {
    name: cleanNameValue(existing?.name || ''),
    email: String(existing?.email || '').trim().toLowerCase().slice(0, 160),
    query: String(existing?.query || '').trim().slice(0, 1000),
  };

  let rejectedPersonalEmail = '';
  let rejectedEmailReason = '';
  let rejectedEmailMessage = '';
  let invalidEmail = '';
  let ignoredWakeWord = false;

  const normalizedInput = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(
      /[,;|]\s*(?=(?:(?:full\s+)?name|(?:(?:work|professional|business|official|company)\s+)?e-?mail(?:\s+id|\s+address)?|query|requirement|req|message|need|details?)\s*[:\-])/gi,
      '\n',
    );
  const rawLines = normalizedInput
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  if (rawLines.length === 0) {
    return {
      draft,
      missing: getMissingDmAccessFields(draft),
      complete: false,
      rejectedPersonalEmail,
      invalidEmail,
      ignoredWakeWord,
    };
  }

  const labelNameRe = /^(?:full\s+)?name\s*[:\-]\s*(.+)$/i;
  const labelEmailRe =
    /^(?:(?:work|professional|business|official|company)\s+)?e-?mail(?:\s+id|\s+address)?\s*[:\-]\s*(.+)$/i;
  const labelQueryRe = /^(?:query|requirement|req|message|need|details?)\s*[:\-]\s*(.+)$/i;

  const validateAndApplyEmail = (rawCandidate) => {
    const extracted = extractEmails(rawCandidate);
    if (extracted.length > 0) {
      const candidate = extracted[0].toLowerCase();
      const check = checkEmailSync(candidate);
      if (check.ok) {
        draft.email = check.email;
        return true;
      }
      invalidEmail = candidate;
      rejectedEmailReason = check.reason;
      rejectedEmailMessage = check.message;
      return false;
    }
    const token = String(rawCandidate || '').trim().split(/\s+/)[0] || '';
    if (token.includes('@')) {
      invalidEmail = token.slice(0, 120);
      rejectedEmailReason = 'invalid';
    }
    return false;
  };

  const unlabeledLines = [];
  let inQueryBlock = false;
  let labeledQueryLines = [];
  let sawAnyLabel = false;

  for (const line of rawLines) {
    const nameMatch = line.match(labelNameRe);
    if (nameMatch) {
      sawAnyLabel = true;
      inQueryBlock = false;
      const val = cleanNameValue(nameMatch[1]);
      if (isValidPersonName(val, wakeWords)) {
        draft.name = val;
      }
      continue;
    }

    const emailMatch = line.match(labelEmailRe);
    if (emailMatch) {
      sawAnyLabel = true;
      inQueryBlock = false;
      validateAndApplyEmail(emailMatch[1]);
      continue;
    }

    const queryMatch = line.match(labelQueryRe);
    if (queryMatch) {
      sawAnyLabel = true;
      inQueryBlock = true;
      labeledQueryLines.push(queryMatch[1].trim());
      continue;
    }

    if (inQueryBlock) {
      labeledQueryLines.push(line);
      continue;
    }

    unlabeledLines.push(line);
  }

  if (labeledQueryLines.length > 0) {
    const combinedQuery = labeledQueryLines.join('\n').trim().slice(0, 1000);
    if (isValidQueryValue(combinedQuery, wakeWords)) {
      draft.query = combinedQuery;
    }
  }

  // Handle unlabeled email(s) anywhere in remaining lines, including comma-separated values
  // like "Rahul Sharma, rahul@company.com, Need 2 ITSM, ITOM developers".
  const remainingLines = [];
  for (const line of unlabeledLines) {
    const foundEmails = extractEmails(line);
    const hasAtToken = !draft.email && line.includes('@');
    if (line.includes(',') && (foundEmails.length > 0 || hasAtToken)) {
      const commaParts = line
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      const nonEmailParts = [];
      let extractedEmailHere = false;
      for (const part of commaParts) {
        const partEmails = extractEmails(part);
        if (partEmails.length > 0) {
          if (!draft.email) {
            validateAndApplyEmail(part);
          }
          extractedEmailHere = true;
          let stripped = part;
          for (const em of partEmails) {
            stripped = stripped.replace(em, ' ');
          }
          stripped = stripped.replace(/^[\s,;:\-|]+|[\s,;:\-|]+$/g, '').trim();
          if (stripped) nonEmailParts.push(stripped);
          continue;
        }
        if (!draft.email && !extractedEmailHere && part.includes('@') && /^\S+@\S*$/.test(part)) {
          invalidEmail = part.slice(0, 120);
          continue;
        }
        nonEmailParts.push(part);
      }

      if (nonEmailParts.length === 1) {
        remainingLines.push(nonEmailParts[0]);
      } else if (nonEmailParts.length >= 2) {
        // Assign whichever single token looks like a person's name, and join the rest
        // with ", " so commas inside the query (e.g. "ITSM, ITOM devs") stay intact.
        let nameIdx = -1;
        if (!draft.name) {
          if (looksLikePersonName(nonEmailParts[0], wakeWords)) {
            nameIdx = 0;
          } else if (looksLikePersonName(nonEmailParts[nonEmailParts.length - 1], wakeWords)) {
            nameIdx = nonEmailParts.length - 1;
          }
        }
        if (nameIdx !== -1) {
          draft.name = cleanNameValue(nonEmailParts[nameIdx]);
          const rest = nonEmailParts.filter((_, idx) => idx !== nameIdx).join(', ').trim().slice(0, 1000);
          if (!draft.query && isValidQueryValue(rest, wakeWords)) {
            draft.query = rest;
          }
        } else {
          const rest = nonEmailParts.join(', ').trim().slice(0, 1000);
          if (!draft.query && isValidQueryValue(rest, wakeWords)) {
            draft.query = rest;
          }
        }
      }
      continue;
    }

    if (foundEmails.length > 0) {
      if (!draft.email) {
        validateAndApplyEmail(line);
      }
      let stripped = line;
      for (const em of foundEmails) {
        stripped = stripped.replace(em, ' ');
      }
      stripped = stripped.replace(/^[\s,;:\-|]+|[\s,;:\-|]+$/g, '').trim();
      if (stripped) {
        remainingLines.push(stripped);
      }
      continue;
    }
    if (!draft.email && line.includes('@') && /^\S+@\S*$/.test(line)) {
      invalidEmail = line.slice(0, 120);
      continue;
    }
    remainingLines.push(line);
  }

  // Assign unlabeled text smartly based on what is still missing.
  if (remainingLines.length > 0) {
    const joined = remainingLines.join('\n').trim();
    if (!sawAnyLabel && isPureGreetingOrWake(joined, wakeWords)) {
      ignoredWakeWord = true;
    } else if (remainingLines.length >= 2) {
      let queryStartIdx = 0;
      if (!draft.name && looksLikePersonName(remainingLines[0], wakeWords)) {
        draft.name = cleanNameValue(remainingLines[0]);
        queryStartIdx = 1;
      }
      const queryPart = remainingLines.slice(queryStartIdx).join('\n').trim().slice(0, 1000);
      if (!draft.query && isValidQueryValue(queryPart, wakeWords)) {
        draft.query = queryPart;
      }
    } else {
      const onlyLine = remainingLines[0];
      const missingBefore = getMissingDmAccessFields(draft);
      if (missingBefore.length === 1 && missingBefore[0] === 'name') {
        if (isValidPersonName(onlyLine, wakeWords)) {
          draft.name = cleanNameValue(onlyLine);
        }
      } else if (missingBefore.length === 1 && missingBefore[0] === 'query') {
        if (isValidQueryValue(onlyLine, wakeWords)) {
          draft.query = onlyLine.slice(0, 1000);
        }
      } else if (!draft.name && looksLikePersonName(onlyLine, wakeWords)) {
        draft.name = cleanNameValue(onlyLine);
      } else if (!draft.query && isValidQueryValue(onlyLine, wakeWords)) {
        // Avoid accidentally turning a single short word like "rahul" into a query when email is still missing.
        if (draft.name || REQUIREMENT_HINT_RE.test(onlyLine) || onlyLine.split(/\s+/).length >= 4 || /\d/.test(onlyLine)) {
          draft.query = onlyLine.slice(0, 1000);
        }
      }
    }
  }

  const missing = getMissingDmAccessFields(draft);
  return {
    draft,
    missing,
    complete: missing.length === 0,
    rejectedPersonalEmail,
    rejectedEmailReason,
    rejectedEmailMessage,
    invalidEmail,
    ignoredWakeWord,
  };
}

export function getMissingDmAccessFields(draft = EMPTY_DM_ACCESS_DRAFT) {
  const missing = [];
  if (!String(draft?.name || '').trim()) missing.push('name');
  if (!String(draft?.email || '').trim()) missing.push('email');
  if (!String(draft?.query || '').trim()) missing.push('query');
  return missing;
}

const DM_FIELD_LABELS = {
  name: '*Full Name*',
  email: '*Email ID* (verified via OTP)',
  query: '*Your Requirement / Query*',
};

export function buildDmAccessMissingDetailsReply({
  draft = EMPTY_DM_ACCESS_DRAFT,
  missing = [],
  rejectedPersonalEmail = '',
  rejectedEmailMessage = '',
  invalidEmail = '',
  ignoredWakeWord = false,
} = {}) {
  const lines = [];
  if (rejectedEmailMessage) {
    lines.push(`⚠️ ${rejectedEmailMessage}`);
  } else if (rejectedPersonalEmail) {
    lines.push(
      `⚠️ Please share a valid email address — *${rejectedPersonalEmail}* wasn't accepted.`,
    );
  } else if (invalidEmail) {
    lines.push(`⚠️ *${invalidEmail}* doesn't look like a valid email address. Please type a valid email (e.g. *name@domain.com*).`);
  } else if (ignoredWakeWord) {
    lines.push('ℹ️ All 3 details are required to submit your access request.');
  }

  const captured = [];
  if (draft?.name) captured.push(`Name: *${draft.name}*`);
  if (draft?.email) captured.push(`Email: *${draft.email}*`);
  if (draft?.query) captured.push('Query: *Saved*');
  if (captured.length > 0) {
    lines.push(`✅ Received — ${captured.join(' · ')}`);
  }

  if (missing.length === 3) {
    lines.push(
      '',
      'Please share all 3 required details:',
      '• *Full Name*',
      '• *Email ID* (verified via OTP)',
      '• *Your Requirement / Query*',
      '',
      '_Example:_',
      'Name: Rahul Sharma',
      'Email: rahul@company.com',
      'Query: Need 2 ServiceNow ITSM developers',
    );
  } else if (missing.length === 1) {
    lines.push('', `Please share your ${DM_FIELD_LABELS[missing[0]]} to complete your request.`);
  } else if (missing.length === 2) {
    lines.push(
      '',
      'Please share the remaining required details:',
      ...missing.map((k) => `• ${DM_FIELD_LABELS[k]}`),
    );
  }

  lines.push('', '_Reply *end* anytime to cancel._');
  return {
    type: 'text',
    text: lines.join('\n').trim(),
  };
}

export function truncateButtonLabel(label, maxLen = 20) {
  const clean = String(label || '').trim().replace(/\s+/g, ' ');
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * Resolves how an incoming DM should be handled across both edge cases:
 * 1) Unknown numbers (query gate when DM is restricted, until Admin approves)
 * 2) Members belonging to 1 or 2+ enabled client groups (strict group scoping)
 *
 * Precedence:
 * - Explicit BLOCKED always wins.
 * - Explicit APPROVED with custom profile scoping (showAllCandidates === false) wins.
 * - Membership in 1 enabled client group -> auto-allow scoped to that group.
 * - Membership in 2+ enabled client groups -> ask user which group they mean.
 * - Explicit APPROVED (all profiles) -> allow in DM.
 * - Otherwise -> query_gate (do NOT show menu or profiles until Admin approves).
 */
function isManualApprovedDoc(dmAccessDoc) {
  if (dmAccessDoc?.status !== 'APPROVED') return false;
  const src = dmAccessDoc.approvalSource;
  // Legacy records without approvalSource are treated as explicit manual approvals.
  return src !== 'GROUP_AUTO' && src !== 'OPEN_DM';
}

export function resolveDmAccess({ dmAccessDoc = null, matchingGroups = [] } = {}) {
  const groups = Array.isArray(matchingGroups) ? matchingGroups : [];
  if (dmAccessDoc?.status === 'BLOCKED') {
    return { mode: 'blocked' };
  }
  if (isManualApprovedDoc(dmAccessDoc) && dmAccessDoc.showAllCandidates === false) {
    return { mode: 'approved', dmAccessDoc };
  }
  if (groups.length === 1) {
    return { mode: 'group_scoped', groupConfig: groups[0] };
  }
  if (groups.length >= 2) {
    return { mode: 'group_select', groups };
  }
  if (isManualApprovedDoc(dmAccessDoc)) {
    return { mode: 'approved', dmAccessDoc };
  }
  return {
    mode: 'query_gate',
    alreadyPending: dmAccessDoc?.status === 'PENDING',
  };
}

export const MAX_STATUS_CHECKS_PER_WINDOW = 3;
export const STATUS_CHECK_WINDOW_MS = 5 * 60 * 1000;
export const DM_STATUS_DAY_TIMEZONE = 'Asia/Kolkata';

const istDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: DM_STATUS_DAY_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Returns the YYYY-MM-DD calendar date key in IST so daily pauses reset at midnight IST
 * regardless of server UTC timezone.
 */
export function getIstDateKey(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  return istDateFormatter.format(date);
}

/**
 * Evaluates a DM status-check attempt for BOTH PENDING and BLOCKED numbers identically:
 * - Up to `maxChecks` checks within a rolling `windowMs` (5 min): send the exact same queue reply.
 * - Exceeding `maxChecks` within `windowMs`: send the day-pause reply once (`limit_reached`).
 * - Further attempts on the same IST day while paused: stay silent (`silent`, no DB write).
 * - Pause lifts automatically at 12:00 AM IST the next day without changing `status`.
 */
export function evaluateDmStatusCheck({
  dmAccessDoc = null,
  now = new Date(),
  maxChecks = MAX_STATUS_CHECKS_PER_WINDOW,
  windowMs = STATUS_CHECK_WINDOW_MS,
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const dateKey = getIstDateKey(nowDate);
  const isSameDay = dmAccessDoc?.statusCheckDate === dateKey;
  const prevCount = isSameDay ? Math.max(0, Number(dmAccessDoc?.statusCheckCount) || 0) : 0;

  if (isSameDay && prevCount > maxChecks) {
    return {
      action: 'silent',
      nextCount: prevCount,
      dateKey,
      timestamps: [],
      shouldPersist: false,
    };
  }

  const cutoffMs = nowMs - windowMs;
  const priorTimestamps =
    isSameDay && Array.isArray(dmAccessDoc?.statusCheckTimestamps)
      ? dmAccessDoc.statusCheckTimestamps
          .map((t) => (t instanceof Date ? t.getTime() : new Date(t).getTime()))
          .filter((ms) => Number.isFinite(ms) && ms >= cutoffMs)
      : [];

  const updatedTimestamps = [...priorTimestamps, nowMs]
    .slice(-(maxChecks + 1))
    .map((ms) => new Date(ms));

  if (updatedTimestamps.length > maxChecks) {
    return {
      action: 'limit_reached',
      nextCount: updatedTimestamps.length,
      dateKey,
      timestamps: updatedTimestamps,
      shouldPersist: true,
    };
  }

  return {
    action: 'allow',
    nextCount: updatedTimestamps.length,
    dateKey,
    timestamps: updatedTimestamps,
    shouldPersist: true,
  };
}

/**
 * Single identical reply used for BOTH PENDING and BLOCKED (rejected) DM numbers so they
 * remain completely indistinguishable to the sender.
 */
export function buildDmQueueReply() {
  return {
    type: 'text',
    text: "🙏 Your request is currently in our queue. You'll be notified as soon as it's approved.",
  };
}

export function buildDmAccessQueryPromptReply({ alreadyPending = false } = {}) {
  if (alreadyPending) {
    return buildDmQueueReply();
  }
  return {
    type: 'text',
    text: [
      '👋 Hi from *EdgeExa* virtual assistant !',
      '',
      ' Please provide the details below to generate your access request:',
      '• *Full Name*',
      '• *Email ID* (verified via OTP)',
      '• *Your Requirement / Query*',
      '',
      '_Example:_',
      '_Rahul Sharma, rahul@domain.com, Need 2 ITSM devs_',
    ].join('\n'),
  };
}

export function buildDmStatusLimitBlockedReply({
  maxChecks = MAX_STATUS_CHECKS_PER_WINDOW,
  windowMinutes = Math.round(STATUS_CHECK_WINDOW_MS / 60000),
} = {}) {
  return {
    type: 'text',
    text: `⛔ You've reached the maximum limit of ${maxChecks} status checks within ${windowMinutes} minutes. Access is temporarily paused for the rest of the day — please check again tomorrow, or I'll notify you as soon as your request is approved.`,
  };
}

export function buildDmBlockedReply() {
  return buildDmQueueReply();
}

export function buildDmQuerySubmittedReply() {
  return {
    type: 'text',
    text: "Thank you for sharing the details your request has been sent for approval !",
  };
}

export function buildEmailOtpPromptReply({
  email = '',
  purpose = 'primary', // 'dm_access' | 'primary'
  expiresMinutes = 10,
} = {}) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const body = [
    `📧 I've sent a 6-digit verification code to *${cleanEmail}*.`,
    `Please reply with the *6-digit OTP* to verify this email _(expires in ${expiresMinutes} minutes)_.`,
    '',
    '_Didn\'t receive it? Check spam/junk or tap *Resend OTP*._',
  ].join('\n');

  const buttons =
    purpose === 'dm_access'
      ? [
          { id: 'resend', text: '🔄 Resend OTP' },
          { id: 'change', text: '✏️ Change Email' },
          { id: 'end', text: '❌ Exit' },
        ]
      : [
          { id: 'resend', text: '🔄 Resend OTP' },
          { id: 'change', text: '✏️ Change Email' },
          { id: 'back', text: '🔙 Back' },
          { id: 'menu', text: '📋 Main Menu' },
          { id: 'end', text: '❌ Exit' },
        ];

  const fallbackLines = [
    body,
    '',
    '• *resend* — Resend OTP',
    '• *change* — Change Email',
    ...(purpose === 'dm_access' ? [] : ['• *back* — Back', '• *menu* — Main Menu']),
    '• *end* — Exit',
  ];

  return {
    type: 'reply_buttons',
    body,
    text: fallbackLines.join('\n'),
    buttons,
  };
}

export function buildDmGroupChoiceReply({ groups = [], isRetry = false } = {}) {
  const limited = (Array.isArray(groups) ? groups : []).slice(0, 9);
  const header = isRetry
    ? "⚠️ I didn't catch that selection. Please choose the account you're inquiring about:"
    : "👋 Welcome to *EdgeExa*! I'm your virtual assistant — you're part of more than one client group.\nWhich account are you inquiring about?";
  const numberedLines = limited.map(
    (g, idx) => `${idx + 1}. 📋 *${String(g.name || 'Client Group').trim()}*`,
  );
  const fallbackText = [header, '', ...numberedLines, '', '_Reply with a number (or *end* to exit)._'].join(
    '\n',
  );
  const buttons = limited.map((g, idx) => ({
    id: `dm_grp_${idx + 1}`,
    text: `📋 ${truncateButtonLabel(g.name || `Group ${idx + 1}`, 17)}`,
  }));
  buttons.push({ id: 'end', text: '❌ Exit' });

  return {
    type: 'reply_buttons',
    text: fallbackText,
    body: header,
    buttons,
  };
}

/**
 * Matches a user reply (button id `dm_grp_N`, bare number `N`, or group name)
 * against the exact ordered list of group options previously shown.
 */
export function pickDmGroupOption(text, groups = []) {
  const list = Array.isArray(groups) ? groups.slice(0, 9) : [];
  if (list.length === 0) return null;
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.)]+$/, '')
    .trim();
  if (!clean) return null;

  const idMatch = clean.match(/^dm_grp_(\d+)$/);
  if (idMatch) {
    const idx = Number(idMatch[1]) - 1;
    return idx >= 0 && idx < list.length ? list[idx] : null;
  }
  if (/^\d+$/.test(clean)) {
    const idx = Number(clean) - 1;
    return idx >= 0 && idx < list.length ? list[idx] : null;
  }
  const exactName = list.find((g) => String(g.name || '').trim().toLowerCase() === clean);
  if (exactName) return exactName;

  const partialMatches = list.filter((g) =>
    truncateButtonLabel(g.name || '', 17).toLowerCase().replace(/…$/, '') ===
    clean.replace(/…$/, ''),
  );
  return partialMatches.length === 1 ? partialMatches[0] : null;
}

/**
 * Chooses notification recipient(s) for unknown-DM access request emails.
 */
export function resolveDmNotifyRecipients({
  spokespersonEmail = '',
  dmNotifyEmail = '',
  repEmail = '',
} = {}) {
  const cleanSp = String(spokespersonEmail || '').trim().toLowerCase();
  const cleanNotify = String(dmNotifyEmail || '').trim().toLowerCase();
  const cleanRep = String(repEmail || '').trim().toLowerCase();

  const to = cleanSp || cleanNotify || cleanRep;
  const ccEmails = [];
  if (cleanSp && cleanNotify && cleanNotify !== cleanSp) {
    ccEmails.push(cleanNotify);
  }
  return { to, ccEmails };
}

export function responseForDmApprovalStatus({ status = '', alreadyPending = false } = {}) {
  if (status === 'APPROVED') {
    return {
      type: 'text',
      text: '✅ Your access has been approved! You can send me *Hi* anytime to get started.',
    };
  }
  if (status === 'BLOCKED') {
    return buildDmBlockedReply();
  }
  if (status === 'PENDING' || alreadyPending) {
    return buildDmQueueReply();
  }
  return {
    type: 'text',
    text: "ℹ️ Your access request is still being processed. You'll be notified once it's approved.",
  };
}