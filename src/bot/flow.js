import {
  extractCandidateIds,
  extractEmail,
  extractEmails,
  isGreetingOrReset,
  matchesWakeWord,
  normalizeText,
  parseExtendCommand,
  parseInterviewSlots,
  parseRequirementInput,
  resolveTimezoneFromPhone,
  stripWakePhrase,
  validateInterviewSlots,
} from './parser.js';
import { matchCandidates } from './matcher.js';
import { buildEmailOtpPromptReply } from './dmGate.js';
import { checkEmailSync } from '../services/emailValidator.js';
import { computeSnapshotPageInfo, SNAPSHOT_PAGE_SIZE } from '../services/listImage.js';

export const SHORT_REPLY_DELAY_MS = 5000;
export const LONG_REPLY_DELAY_MS = 8000;
export const LONG_REPLY_THRESHOLD = 250;
const MAX_NAV_HISTORY = 6;
export const DEFAULT_PAUSE_MINUTES = 10;

const STEP_DISPLAY_LABELS = {
  MAIN_MENU: 'Main Menu',
  GROUP_MENU: 'Menu',
  AWAITING_REQUIREMENT: 'Requirement Search',
  AWAITING_NO_MATCH_ACTION: 'No-Match Follow-up',
  AWAITING_NEXT_ACTION: 'Profile Selection',
  AWAITING_SHORTLIST: 'Shortlist Profiles',
  AWAITING_INTERVIEW_PROMPT: 'Interview Request',
  AWAITING_INTERVIEW_TARGET: 'Interview Selection',
  AWAITING_INTERVIEW_SLOT: 'Interview Slot',
  AWAITING_CALENDAR_INVITE: 'Calendar Invite',
  AWAITING_EMAIL_CONFIRM: 'Email Confirmation',
  AWAITING_EMAIL: 'Email Entry',
  AWAITING_EMAIL_OTP: 'Email OTP Verification',
  AWAITING_EXTRA_EMAILS: 'CC Emails',
  AWAITING_SPECIFIC_INSTRUCTIONS: 'Specific Instructions',
  AWAITING_SUPPORT_QUERY: 'Support Query',
};

function stripCommandDecorations(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[!.]+$/, '')
    .trim();
}

function isPauseCommand(value) {
  const cleaned = stripCommandDecorations(value);
  return (
    cleaned === 'pause' ||
    cleaned === 'pause session' ||
    /^pause\s+(?:for\s+)?10\s*(?:m|min|mins|minutes?)?$/.test(cleaned)
  );
}

function isResumeCommand(value) {
  const cleaned = stripCommandDecorations(value);
  return cleaned === 'resume' || cleaned === 'resume step' || cleaned === 'resume now';
}

function isRestartCommand(value) {
  const cleaned = stripCommandDecorations(value);
  return cleaned === 'restart' || cleaned === 'start fresh';
}

function isSimpleGreeting(value) {
  const cleaned = stripCommandDecorations(value);
  return /^(?:hi+|hello+|hey+|hlo+|hy+|namaste|start)$/.test(cleaned);
}

/**
 * Resolves a polite time-of-day greeting from the sender's country prefix.
 * Falls back to "Hello" for unknown/multi-timezone numbers or late-night hours (21:00–04:59).
 */
export function getTimeGreeting({ phoneDigits = '', nowMs = Date.now() } = {}) {
  const tzInfo = resolveTimezoneFromPhone(phoneDigits);
  if (!tzInfo) return 'Hello';

  try {
    const rawHour = new Intl.DateTimeFormat('en-GB', {
      timeZone: tzInfo.timeZone,
      hour: '2-digit',
      hour12: false,
    }).format(new Date(nowMs));
    const hour = Number(rawHour) % 24;
    if (hour >= 5 && hour < 12) return 'Good morning';
    if (hour >= 12 && hour < 17) return 'Good afternoon';
    if (hour >= 17 && hour < 21) return 'Good evening';
    return 'Hello';
  } catch {
    return 'Hello';
  }
}

const MAX_ALL_SNAPSHOTS = 25;

const NAV_FOOTER = [
  '• *back* — Back',
  '• *menu* — Main Menu',
  '• *end* — End Session',
].join('\n');

export const NAV_BUTTONS = [
  { id: 'back', text: '🔙 Back' },
  { id: 'menu', text: '📋 Main Menu' },
  { id: 'end', text: '❌ Exit' },
];

const MAIN_MENU_BUTTONS = [
  { id: '1', text: '🔍 Explore Profiles' },
  { id: '2', text: '📞 Speak to Rep' },
  { id: '3', text: '🆘 Help & Support' },
  { id: 'end', text: '❌ Exit' },
];

const GROUP_MENU_BUTTONS = [
  { id: '1', text: '📋 List All Bench Profiles' },
  { id: '2', text: '🎯 List Specific Profiles' },
  { id: 'end', text: '❌ Exit' },
];

const NO_MATCH_BUTTONS = [
  { id: '1', text: '✉️ Email Requirement' },
  ...NAV_BUTTONS,
];

const INTERVIEW_TARGET_BUTTONS = [
  { id: '1', text: '👥 All Shortlist' },
  ...NAV_BUTTONS,
];

const CALENDAR_INVITE_BUTTONS = [
  { id: '1', text: '✅ Yes' },
  { id: '2', text: '❌ No' },
  ...NAV_BUTTONS,
];

const EMAIL_CONFIRM_BUTTONS = [
  { id: '1', text: '✅ Confirm Email' },
  { id: '2', text: '✏️ Change Email' },
  ...NAV_BUTTONS,
];

export const EXTRA_EMAILS_BUTTONS = [
  { id: 'no', text: '⏭️ Skip CC' },
  ...NAV_BUTTONS,
];

export const SPECIFIC_INSTRUCTIONS_BUTTONS = [
  { id: 'skip', text: '⏭️ None / Send Now' },
  ...NAV_BUTTONS,
];

function getPostCvButtons(matchedIds) {
  const buttons = [
    { id: '1', text: '📅 Schedule Interview(s)' },
    { id: '2', text: '✉️ Email CV(s) Only' },
  ];
  if (Array.isArray(matchedIds) && matchedIds.length > 0) {
    buttons.push({ id: '3', text: '🔙 Back' });
  }
  buttons.push({ id: 'menu', text: '📋 Main Menu' }, { id: 'end', text: '❌ Exit' });
  return buttons;
}

function getSnapshotButtons({ totalCount, page = 0, pageSize = SNAPSHOT_PAGE_SIZE }) {
  const info = computeSnapshotPageInfo(totalCount, page, pageSize);
  const buttons = [];
  if (info.prevCount > 0) {
    buttons.push({ id: 'page_prev', text: `⬅️ Prev ${info.prevCount}` });
  }
  if (info.nextCount > 0) {
    buttons.push({ id: 'page_next', text: `➡️ Next ${info.nextCount}` });
  }
  if (info.totalCount > 1) {
    buttons.push({ id: 'all', text: `📂 Detail All Profiles (${info.totalCount})` });
  }
  buttons.push(...NAV_BUTTONS);
  return buttons;
}

function withNav(text) {
  const clean = String(text ?? '').trim();
  return clean ? `${clean}\n\n${NAV_FOOTER}` : NAV_FOOTER;
}

function makePromptReply({ body, text, buttons }) {
  const fallbackText = String(text ?? body ?? '').trim();
  const cleanBody = String(body ?? fallbackText).trim();
  if (Array.isArray(buttons) && buttons.length > 0) {
    return {
      type: 'reply_buttons',
      text: fallbackText,
      body: cleanBody,
      buttons,
    };
  }
  return { type: 'text', text: fallbackText };
}

function prependHeaderToReplies(header, replies) {
  const cleanHeader = String(header ?? '').trim();
  const firstPromptIdx = replies.findIndex((r) => r.type === 'reply_buttons' || r.type === 'text');
  if (firstPromptIdx === -1) {
    return [{ type: 'text', text: cleanHeader }];
  }
  const target = replies[firstPromptIdx];
  const nextText = target.text ? `${cleanHeader}\n\n${target.text}` : cleanHeader;
  if (target.type === 'reply_buttons') {
    const nextBody = target.body ? `${cleanHeader}\n\n${target.body}` : cleanHeader;
    return [{ ...target, text: nextText, body: nextBody }];
  }
  return [{ type: 'text', text: nextText }];
}

/**
 * Computes the next session expiry timestamp without shrinking an active extension.
 */
export function computeSessionExpiresAt({
  nowMs,
  timeoutMs,
  extendMinutes = 0,
  existingExpiresAt = null,
  graceMs = 0,
}) {
  const effectiveTimeoutMs = extendMinutes ? extendMinutes * 60 * 1000 : timeoutMs;
  const candidate = nowMs + effectiveTimeoutMs + graceMs;
  const existingMs =
    existingExpiresAt instanceof Date
      ? existingExpiresAt.getTime()
      : existingExpiresAt
        ? new Date(existingExpiresAt).getTime()
        : 0;
  const floorMs = Number.isFinite(existingMs) ? existingMs : 0;
  return new Date(Math.max(candidate, floorMs));
}

/**
 * Returns the typing/send delay in ms: 5s for short replies, 8s for long text or image replies.
 */
export function computeReplyDelayMs(
  reply,
  {
    threshold = LONG_REPLY_THRESHOLD,
    shortMs = SHORT_REPLY_DELAY_MS,
    longMs = LONG_REPLY_DELAY_MS,
  } = {},
) {
  if (!reply) return shortMs;
  if (
    reply.type === 'image' ||
    reply.type === 'full_list_image' ||
    reply.type === 'generated_snapshot'
  ) {
    return longMs;
  }
  const textLen = typeof reply.text === 'string' ? reply.text.trim().length : 0;
  return textLen >= threshold ? longMs : shortMs;
}

function isPrivateOrReservedIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

function isPrivateOrReservedHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return isPrivateOrReservedIpv4(host);
  }
  if (host.includes(':')) {
    if (host === '::' || host === '::1') return true;
    // IPv4-mapped IPv6 (dotted ::ffff:127.0.0.1 or hex ::ffff:7f00:1)
    const v4MappedDotted = host.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (v4MappedDotted) return isPrivateOrReservedIpv4(v4MappedDotted[1]);
    const v4MappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (v4MappedHex) {
      const hi = parseInt(v4MappedHex[1], 16);
      const lo = parseInt(v4MappedHex[2], 16);
      return isPrivateOrReservedIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    if (/^(?:fc|fd)[0-9a-f]{2}:/.test(host)) return true; // unique local
    if (/^fe[89ab][0-9a-f]:/.test(host)) return true; // link-local
  }
  return false;
}

function hasWord(text, pattern) {
  return new RegExp(`\\b(?:${pattern})\\b`, 'i').test(text);
}

function isNegatedWord(text, pattern) {
  return new RegExp(
    `\\b(?:not|no|never|don'?t|dont|isn'?t|isnt|won'?t|wont|except|skip)\\b(?:\\s+\\w+){0,2}\\s+(?:${pattern})\\b`,
    'i',
  ).test(text);
}

function matchesPositiveKeyword(text, pattern) {
  return hasWord(text, pattern) && !isNegatedWord(text, pattern);
}

export function isSafeHttpsUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return false;
  }
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    if (isPrivateOrReservedHost(url.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

export function formatPlatformLabel(candidates) {
  const seen = new Map();
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (!c || c.active === false) continue;
    const raw = String(c.platform || '').trim();
    if (!raw) continue;
    const key = raw.toLowerCase();
    if (!seen.has(key)) seen.set(key, raw);
  }
  const names = [...seen.values()];
  if (names.length === 0) return '';
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} & ${names[1]}`;
  return `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]}`;
}

function buildWelcomeLead(greeting = '') {
  const clean = String(greeting || '').trim();
  return clean
    ? `👋 ${clean}! Welcome to *EdgeExa*. I'm your virtual assistant — how can I help you today?`
    : "👋 Welcome to *EdgeExa*! I'm your virtual assistant — how can I help you today?";
}

export function buildMainMenuText(greeting = '') {
  return [
    buildWelcomeLead(greeting),
    '',
    '1. 🔍 *Explore Bench Profiles*',
    '2. 📞 *Speak with a Representative*',
    '3. 🆘 *Help & Support*',
  ].join('\n');
}

function buildMainMenuButtonBody(greeting = '') {
  return buildWelcomeLead(greeting);
}

export function buildGroupMenuText(customText = '', candidates = [], greeting = '') {
  const clean = typeof customText === 'string' ? customText.trim() : '';
  if (clean) return clean;
  return [
    buildWelcomeLead(greeting),
    '',
    '1. 📋 *List All Bench Profiles*',
    '2. 🎯 *List Specific Profiles* _(filter by modules, experience, or role)_',
  ].join('\n');
}

function buildGroupMenuButtonBody(customText = '', candidates = [], greeting = '') {
  const clean = typeof customText === 'string' ? customText.trim() : '';
  if (clean) return clean;
  return buildWelcomeLead(greeting);
}

function buildClosingFooter(primaryWakeWord = 'hi', config = {}) {
  if (config?.isGroupSession) {
    return '🙏 _Thank you for connecting with *EdgeExa Virtual Assistant*. Tag me in this group anytime to reconnect._';
  }
  return `🙏 _Thank you for connecting with *EdgeExa Virtual Assistant*. Send *${primaryWakeWord}* anytime to reconnect._`;
}

function buildRequirementPromptBody() {
  return [
    '🎯 Please share your *requirement details* (Platform, Modules, Experience & Role):',
    '',
    '*Example:*',
    'Platform: ServiceNow',
    'Modules: ITSM, IRM',
    'Experience: 5–7 years',
    'Role: Specialist',
    '',
    '_Or send it in a single line, e.g. `ServiceNow ITSM 5+ years` or `Ivanti 5+ yrs`._',
  ].join('\n');
}

function buildRequirementPromptText() {
  return withNav(buildRequirementPromptBody());
}

function buildContactUsText(rep, primaryWakeWord, config) {
  const header = rep.role ? `*${rep.name}* — ${rep.role}` : `*${rep.name}*`;
  const lines = [
    '📞 Feel free to reach out to our representative directly:',
    '',
    header,
    `📱 ${rep.phone}`,
  ];
  if (rep.email) lines.push(`✉️ ${rep.email}`);
  if (rep.hours) lines.push(`🕒 ${rep.hours}`);
  lines.push('', buildClosingFooter(primaryWakeWord, config));
  return lines.join('\n');
}

function formatRequirementSummary(req) {
  const parts = [];
  if (req?.platform) parts.push(`Platform: ${req.platform}`);
  if (req?.modules?.length) parts.push(`Modules: ${req.modules.join(', ')}`);
  if (req?.experienceMin !== null && req?.experienceMin !== undefined) {
    parts.push(
      req.experienceMax !== null && req.experienceMax !== undefined
        ? `Exp: ${req.experienceMin}-${req.experienceMax} yrs`
        : `Exp: ${req.experienceMin}+ yrs`,
    );
  }
  if (req?.role) parts.push(`Role: ${req.role}`);
  return parts.join(' | ') || req?.raw || 'N/A';
}

function emptyRequirement() {
  return {
    raw: '',
    platform: '',
    modules: [],
    experienceMin: null,
    experienceMax: null,
    role: '',
  };
}

export const MAX_DM_SESSION_EXTENSIONS = 1;

function emptySession() {
  return {
    state: 'NEW',
    requirement: emptyRequirement(),
    matchedCandidateIds: [],
    snapshotPage: 0,
    selectedCandidateIds: [],
    emailTargetIds: [],
    includeInterviewSlots: false,
    preferredInterviewSlot: '',
    wantsCalendarInvite: null,
    extraEmails: [],
    pendingOtpEmail: '',
    savedEmail: '',
    navHistory: [],
    pausedUntil: null,
    pendingResumeChoice: false,
    extendCount: 0,
  };
}

function snapshotSession(session) {
  if (!session || !session.state || session.state === 'NEW') return null;
  const req = session.requirement || emptyRequirement();
  return {
    state: session.state,
    requirement: {
      raw: String(req.raw || ''),
      platform: String(req.platform || ''),
      modules: Array.isArray(req.modules) ? [...req.modules] : [],
      experienceMin: req.experienceMin ?? null,
      experienceMax: req.experienceMax ?? null,
      role: String(req.role || ''),
    },
    matchedCandidateIds: Array.isArray(session.matchedCandidateIds)
      ? [...session.matchedCandidateIds]
      : [],
    snapshotPage: Number.isInteger(session.snapshotPage) && session.snapshotPage > 0 ? session.snapshotPage : 0,
    selectedCandidateIds: Array.isArray(session.selectedCandidateIds)
      ? [...session.selectedCandidateIds]
      : [],
    emailTargetIds: Array.isArray(session.emailTargetIds) ? [...session.emailTargetIds] : [],
    includeInterviewSlots: Boolean(session.includeInterviewSlots),
    preferredInterviewSlot: String(session.preferredInterviewSlot || ''),
    wantsCalendarInvite:
      typeof session.wantsCalendarInvite === 'boolean' ? session.wantsCalendarInvite : null,
    extraEmails: Array.isArray(session.extraEmails) ? [...session.extraEmails] : [],
    savedEmail: String(session.savedEmail || ''),
  };
}

function pushHistory(current, nextState, { allowSameState = false } = {}) {
  const existing = Array.isArray(current?.navHistory) ? current.navHistory : [];
  const snap = snapshotSession(current);
  if (!snap || (!allowSameState && snap.state === nextState)) {
    return existing.slice(-MAX_NAV_HISTORY);
  }
  const last = existing[existing.length - 1];
  if (last?.state === snap.state) {
    return existing.slice(-MAX_NAV_HISTORY);
  }
  return [...existing, snap].slice(-MAX_NAV_HISTORY);
}

function shortCandidateId(id) {
  return String(id || '').replace(/^EMP-/i, '');
}

function getEffectiveTargetIds(session) {
  if (Array.isArray(session?.emailTargetIds) && session.emailTargetIds.length > 0) {
    return session.emailTargetIds;
  }
  if (Array.isArray(session?.selectedCandidateIds) && session.selectedCandidateIds.length > 0) {
    return session.selectedCandidateIds;
  }
  return Array.isArray(session?.matchedCandidateIds) ? session.matchedCandidateIds : [];
}

function buildMenuEntry(config, candidates) {
  const greeting = config?.senderPhone
    ? getTimeGreeting({ phoneDigits: config.senderPhone, nowMs: Number(config?.nowMs) || Date.now() })
    : '';
  if (config?.isGroupSession) {
    return {
      nextSession: { ...emptySession(), state: 'GROUP_MENU' },
      replies: [
        makePromptReply({
          body: buildGroupMenuButtonBody(config.groupMenuMessage, candidates, greeting),
          text: buildGroupMenuText(config.groupMenuMessage, candidates, greeting),
          buttons: GROUP_MENU_BUTTONS,
          config,
        }),
      ],
      lead: null,
    };
  }
  return {
    nextSession: { ...emptySession(), state: 'MAIN_MENU' },
    replies: [
      makePromptReply({
        body: buildMainMenuButtonBody(greeting),
        text: buildMainMenuText(greeting),
        buttons: MAIN_MENU_BUTTONS,
      }),
    ],
    lead: null,
  };
}

function getShortlistButtons(sharedIds) {
  const count = Array.isArray(sharedIds) ? sharedIds.length : 0;
  return [
    { id: 'all', text: `✅ All (${count})` },
    ...NAV_BUTTONS,
  ];
}

function buildShortlistPromptBody(sharedIds, { includeTextOptions = true } = {}) {
  const list = Array.isArray(sharedIds) ? sharedIds : [];
  const firstId = shortCandidateId(list[0] || 'EMP-101');
  const secondId = list[1] ? shortCandidateId(list[1]) : '';
  const example = secondId ? `*${firstId}* or *${firstId}, ${secondId}*` : `*${firstId}*`;
  const lines = [
    'Which profile(s) would you like to *shortlist*?',
    `Reply with Profile ID(s) _(e.g. ${example})_, or tap *All (${list.length})* below.`,
  ];
  if (includeTextOptions) {
    lines.push(`• Reply *all* to shortlist all ${list.length} Profiles`);
  }
  return lines.join('\n');
}

function buildShortlistPromptText(sharedIds) {
  return withNav(buildShortlistPromptBody(sharedIds, { includeTextOptions: true }));
}

function buildPostCvOptionsBody(selectedIds, matchedIds, { includeTextOptions = true } = {}) {
  const viewedLabel = selectedIds.join(', ');
  const lines = [`*Next steps* _(Shortlisted: ${viewedLabel})_`];
  if (includeTextOptions) {
    lines.push('1. 📅 *Schedule an Interview*', '2. ✉️ *Email Full CV & Summary*');
    if (matchedIds.length > 0) {
      lines.push('3. 🔁 *Explore More / Back to Profiles*');
    }
  }
  lines.push('', '_Tip: Send another Profile ID (e.g. *102*) anytime to add them to your shortlist._');
  return lines.join('\n').trim();
}

function buildPostCvOptionsText(selectedIds, matchedIds) {
  return withNav(buildPostCvOptionsBody(selectedIds, matchedIds, { includeTextOptions: true }));
}

function hasRequirementData(req) {
  return Boolean(
    req &&
      (req.raw ||
        req.platform ||
        (Array.isArray(req.modules) && req.modules.length > 0) ||
        (req.experienceMin !== null && req.experienceMin !== undefined) ||
        req.role),
  );
}

function buildNoMatchBody(requirement, { includeTextOptions = true } = {}) {
  const lines = [
    `I couldn't find a suitable match in our immediate bench for the required profile(s): *${formatRequirementSummary(requirement)}*.`,
    `I can email the requirement to our account associate to check upcoming Profiles and share an update within *2 hours*. You'll be kept in CC for updates.`,
  ];
  if (includeTextOptions) {
    lines.push(
      '',
      '*Next steps:*',
      '1. ✉️ *Email Requirement to our account associate*',
    );
  }
  return lines.join('\n');
}

function buildNoMatchText(requirement) {
  return withNav(buildNoMatchBody(requirement, { includeTextOptions: true }));
}

function buildInterviewTargetBody(selectedIds, includeInterviewSlots, { includeTextOptions = true } = {}) {
  const prompt = includeInterviewSlots
    ? '📅 Which shortlisted profile(s) would you like to schedule an interview for?'
    : '✉️ Which shortlisted profile(s) should I include in the email?';
  const lines = [prompt];
  if (includeTextOptions) {
    lines.push(
      `1. *All Shortlist* (${selectedIds.join(', ')})`,
      `2. *Specific ID(s)* — e.g. *${shortCandidateId(selectedIds[0])}*`,
    );
  } else {
    lines.push(`_Shortlisted: ${selectedIds.join(', ')} — tap All Shortlist or reply with ID(s) like *${shortCandidateId(selectedIds[0])}*._`);
  }
  return lines.join('\n');
}

function buildInterviewTargetText(selectedIds, includeInterviewSlots) {
  return withNav(buildInterviewTargetBody(selectedIds, includeInterviewSlots, { includeTextOptions: true }));
}

function buildInterviewSlotPromptBody(targetIds) {
  return [
    `📅 I'd be happy to coordinate an interview for *${targetIds.join(', ')}*.`,
    'Please share *preferred time slots* (date, time & time zone):',
    '',
    '*Example:*',
    '1. Tomorrow, 3:00 PM IST',
    '2. 26 Dec, 11:00 AM – 1:00 PM IST',
  ].join('\n');
}

function buildInterviewSlotPromptText(targetIds) {
  return withNav(buildInterviewSlotPromptBody(targetIds));
}

function buildCalendarInvitePromptBody({ includeTextOptions = true } = {}) {
  const lines = ['🗓️ Would you like me to send *calendar invite(s)* for interview(s)?'];
  if (includeTextOptions) {
    lines.push('1. ✅ Yes', '2. ❌ No');
  }
  return lines.join('\n');
}

function buildCalendarInvitePromptText() {
  return withNav(buildCalendarInvitePromptBody({ includeTextOptions: true }));
}

function buildEmailConfirmBody(targetIds, cleanSaved, requirement = null, { includeTextOptions = true } = {}) {
  const lines = [];
  if (targetIds.length === 0) {
    lines.push(
      `✉️ Should I email your requirement (*${formatRequirementSummary(requirement)}*) to our account associate and copy *${cleanSaved}* in CC? _(Response within *2 hours*.)_`,
    );
  } else {
    lines.push(
      `✉️ Should I send *CV${targetIds.length > 1 ? 's' : ''} and details* for *${targetIds.join(', ')}* to *${cleanSaved}*?`,
    );
  }
  if (includeTextOptions) {
    lines.push(
      `1. ✅ Yes, ${targetIds.length === 0 ? `copy *${cleanSaved}* in CC` : `send to *${cleanSaved}*`}`,
      '2. ✏️ Use a different email address',
    );
  }
  return lines.join('\n');
}

function buildEmailConfirmText(targetIds, cleanSaved, requirement = null) {
  return withNav(buildEmailConfirmBody(targetIds, cleanSaved, requirement, { includeTextOptions: true }));
}

function buildEmailPromptBody(
  targetIds,
  includeInterviewSlots,
  preferredInterviewSlot,
  requirement = null,
) {
  if (targetIds.length === 0) {
    return `✉️ Please share your *business email address* so I can keep you in CC when emailing *${formatRequirementSummary(requirement)}* to our account associate. Our team will respond within *2 hours*.`;
  }
  if (includeInterviewSlots) {
    const slotPreview = String(preferredInterviewSlot || '').replace(/\n+/g, ' | ');
    return `✅ Preferred slots noted (*${slotPreview}*). Please share your *business email address* to receive the full CV${targetIds.length > 1 ? 's' : ''}, profile summary, and interview confirmation.`;
  }
  return `✉️ Please share your *business email address* to receive the full CV${targetIds.length > 1 ? 's' : ''} and profile summary for *${targetIds.join(', ')}*.`;
}

function buildEmailPromptText(
  targetIds,
  includeInterviewSlots,
  preferredInterviewSlot,
  requirement = null,
) {
  return withNav(
    buildEmailPromptBody(targetIds, includeInterviewSlots, preferredInterviewSlot, requirement),
  );
}

export function buildExtraEmailsPromptBody(clientEmail, { includeTextOptions = true } = {}) {
  const lines = [
    `➕ Would you like to CC any colleagues in addition to *${clientEmail}*?`,
    '• Type email address(es) separated by commas.',
  ];
  if (includeTextOptions) {
    lines.push('• Or reply *no*');
  }
  return lines.join('\n');
}

export function buildExtraEmailsPromptText(clientEmail) {
  return withNav(buildExtraEmailsPromptBody(clientEmail, { includeTextOptions: true }));
}

export function buildSpecificInstructionsBody({ includeTextOptions = true } = {}) {
  const lines = [
    "📝 Please type if there are any specific instructions or additional notes you'd like to convey to our account associate?",
  ];
  if (includeTextOptions) {
    lines.push('• Type your note below', '• Or reply *none* to send now');
  }
  return lines.join('\n');
}

export function buildSpecificInstructionsText() {
  return withNav(buildSpecificInstructionsBody({ includeTextOptions: true }));
}

function buildCandidateImageCaption(candidate) {
  const lines = [
    `👤 *${candidate.candidateId} — ${candidate.name}*`,
    `${candidate.platform || 'ServiceNow'} • ${candidate.title || candidate.roleLabel || 'Specialist'}`,
    `🧩 Modules: ${(candidate.modules || []).join(', ') || 'N/A'}`,
    `💼 Exp: ${candidate.serviceNowExperience || `${candidate.experienceYearsMin}+ Years`} | Availability: ${candidate.availability || 'On request'}`,
    `📍 Location: ${candidate.location || 'Remote'} | Shift: ${candidate.workShift || 'Flexible'}`,
  ].filter(Boolean);

  if (candidate.certifications?.length) {
    lines.push(`🏅 Certifications: ${candidate.certifications.join(', ')}`);
  }
  if (candidate.summary) {
    lines.push('', candidate.summary);
  }

  const caption = lines.join('\n');
  return caption.length > 1000 ? `${caption.slice(0, 997)}...` : caption;
}

function buildSnapshotBody(
  matchedList,
  { requirement = null, page = 0, pageSize = SNAPSHOT_PAGE_SIZE, includeTextOptions = true } = {},
) {
  const platformLabel = formatPlatformLabel(matchedList) || 'tech';
  const count = matchedList.length;
  const pageInfo = computeSnapshotPageInfo(count, page, pageSize);
  const visibleSlice = matchedList.slice(pageInfo.startIdx, pageInfo.endIdx);
  const header = `📋 Here ${count === 1 ? 'is the' : 'are all the'} available bench profile${count === 1 ? '' : 's'}.`;
  const pageLine =
    pageInfo.totalPages > 1
      ? `📄 Showing *${pageInfo.rangeStart}–${pageInfo.rangeEnd}* of *${count}* _(Page ${pageInfo.page + 1}/${pageInfo.totalPages})_`
      : '';
  const hasFilter =
    requirement &&
    (requirement.platform ||
      requirement.modules?.length > 0 ||
      requirement.experienceMin !== null ||
      requirement.role);
  const filterLine = hasFilter ? `🔎 Filter: *${formatRequirementSummary(requirement)}*` : '';
  const firstId = shortCandidateId(visibleSlice[0]?.candidateId || matchedList[0]?.candidateId || 'EMP-101');
  const secondId = visibleSlice[1]?.candidateId
    ? shortCandidateId(visibleSlice[1].candidateId)
    : matchedList[1]?.candidateId
      ? shortCandidateId(matchedList[1].candidateId)
      : '';
  const exampleHint = secondId
    ? `e.g. *${firstId}* or *${firstId}, ${secondId}*`
    : `e.g. *${firstId}*`;

  const lines = [
    header,
    pageLine,
    filterLine,
    '',
    `Send the Profile ID(s) (${exampleHint}) to view detailed *Profile${count === 1 ? '' : 's'}*.`,
  ];
  if (includeTextOptions) {
    if (count > 1) {
      lines.push(`• Reply *all* to view all ${count} Profiles`);
    }
    lines.push('• Reply *2* for List Specific Profiles');
    if (pageInfo.totalPages > 1) {
      const navHints = [];
      if (pageInfo.page + 1 < pageInfo.totalPages) navHints.push('*next*');
      if (pageInfo.page > 0) navHints.push('*prev page*');
      if (navHints.length > 0) lines.push(`• Reply ${navHints.join(' / ')} for more profiles`);
    }
  }

  return lines
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n');
}

function buildSnapshotCaption(matchedList, { requirement = null, page = 0, pageSize = SNAPSHOT_PAGE_SIZE } = {}) {
  return withNav(buildSnapshotBody(matchedList, { requirement, page, pageSize, includeTextOptions: true }));
}

function makeSnapshotPromptReply(effectiveList, { requirement = null, page = 0, pageSize = SNAPSHOT_PAGE_SIZE, config = {} } = {}) {
  return makePromptReply({
    body: buildSnapshotBody(effectiveList, { requirement, page, pageSize, includeTextOptions: false }),
    text: buildSnapshotCaption(effectiveList, { requirement, page, pageSize }),
    buttons: getSnapshotButtons({ totalCount: effectiveList.length, page, pageSize }),
    config,
  });
}

/**
 * Re-renders the exact prompt/content for a session state.
 * Shared by "back" (Previous Menu, includeImages: true), "extend" and "resume" (includeImages: false).
 */
export function renderStateReplies(session, activeCandidates, config, { includeImages = true } = {}) {
  const state = session?.state;
  const candidateMap = new Map(
    (Array.isArray(activeCandidates) ? activeCandidates : []).map((c) => [
      String(c.candidateId).toUpperCase(),
      c,
    ]),
  );

  if (state === 'GROUP_MENU') {
    return [
      makePromptReply({
        body: buildGroupMenuButtonBody(config?.groupMenuMessage, activeCandidates),
        text: buildGroupMenuText(config?.groupMenuMessage, activeCandidates),
        buttons: GROUP_MENU_BUTTONS,
        config,
      }),
    ];
  }
  if (state === 'MAIN_MENU') {
    return [
      makePromptReply({
        body: buildMainMenuButtonBody(),
        text: buildMainMenuText(),
        buttons: MAIN_MENU_BUTTONS,
      }),
    ];
  }
  if (state === 'AWAITING_REQUIREMENT') {
    return [
      makePromptReply({
        body: buildRequirementPromptBody(),
        text: buildRequirementPromptText(),
        buttons: NAV_BUTTONS,
        config,
      }),
    ];
  }
  if (state === 'AWAITING_NO_MATCH_ACTION') {
    return [
      makePromptReply({
        body: buildNoMatchBody(session.requirement, { includeTextOptions: false }),
        text: buildNoMatchText(session.requirement),
        buttons: NO_MATCH_BUTTONS,
        config,
      }),
    ];
  }
  if (state === 'AWAITING_NEXT_ACTION') {
    const matchedIds = Array.isArray(session.matchedCandidateIds) ? session.matchedCandidateIds : [];
    const listToShow = matchedIds.map((id) => candidateMap.get(String(id).toUpperCase())).filter(Boolean);
    const effectiveList = listToShow.length > 0 ? listToShow : activeCandidates;
    const pageInfo = computeSnapshotPageInfo(effectiveList.length, session.snapshotPage || 0, SNAPSHOT_PAGE_SIZE);
    const platformLabel = formatPlatformLabel(effectiveList) || 'Tech';
    const heading = 'List All Bench Profiles';
    const promptReply = makeSnapshotPromptReply(effectiveList, {
      requirement: session.requirement,
      page: pageInfo.page,
      pageSize: pageInfo.pageSize,
      config,
    });
    if (includeImages && effectiveList.length > 0) {
      return [
        {
          type: 'full_list_image',
          heading,
          candidateIds: effectiveList.map((c) => c.candidateId),
          page: pageInfo.page,
          pageSize: pageInfo.pageSize,
        },
        promptReply,
      ];
    }
    return [promptReply];
  }
  if (state === 'AWAITING_SHORTLIST') {
    const sharedIds =
      Array.isArray(session.selectedCandidateIds) && session.selectedCandidateIds.length > 0
        ? session.selectedCandidateIds
        : session.matchedCandidateIds || [];
    return [
      makePromptReply({
        body: buildShortlistPromptBody(sharedIds, { includeTextOptions: false }),
        text: buildShortlistPromptText(sharedIds),
        buttons: getShortlistButtons(sharedIds),
        config,
      }),
    ];
  }
  if (state === 'AWAITING_INTERVIEW_PROMPT') {
    const selectedIds =
      Array.isArray(session.selectedCandidateIds) && session.selectedCandidateIds.length > 0
        ? session.selectedCandidateIds
        : session.matchedCandidateIds || [];
    const matchedIds = Array.isArray(session.matchedCandidateIds) ? session.matchedCandidateIds : [];
    return [
      makePromptReply({
        body: buildPostCvOptionsBody(selectedIds, matchedIds, { includeTextOptions: false }),
        text: buildPostCvOptionsText(selectedIds, matchedIds),
        buttons: getPostCvButtons(matchedIds),
        config,
      }),
    ];
  }
  if (state === 'AWAITING_INTERVIEW_TARGET') {
    const selectedIds =
      Array.isArray(session.selectedCandidateIds) && session.selectedCandidateIds.length > 0
        ? session.selectedCandidateIds
        : session.matchedCandidateIds || [];
    return [
      makePromptReply({
        body: buildInterviewTargetBody(selectedIds, Boolean(session.includeInterviewSlots), {
          includeTextOptions: false,
        }),
        text: buildInterviewTargetText(selectedIds, Boolean(session.includeInterviewSlots)),
        buttons: INTERVIEW_TARGET_BUTTONS,
        config,
      }),
    ];
  }
  if (state === 'AWAITING_INTERVIEW_SLOT') {
    const targetIds = getEffectiveTargetIds(session);
    return [
      makePromptReply({
        body: buildInterviewSlotPromptBody(targetIds),
        text: buildInterviewSlotPromptText(targetIds),
        buttons: NAV_BUTTONS,
        config,
      }),
    ];
  }
  if (state === 'AWAITING_CALENDAR_INVITE') {
    return [
      makePromptReply({
        body: buildCalendarInvitePromptBody({ includeTextOptions: false }),
        text: buildCalendarInvitePromptText(),
        buttons: CALENDAR_INVITE_BUTTONS,
        config,
      }),
    ];
  }
  if (state === 'AWAITING_EMAIL_CONFIRM') {
    const saved = String(session.savedEmail || config?.savedClientEmail || '').trim().toLowerCase();
    const targetIds = getEffectiveTargetIds(session);
    return [
      makePromptReply({
        body: buildEmailConfirmBody(targetIds, saved, session.requirement, {
          includeTextOptions: false,
        }),
        text: buildEmailConfirmText(targetIds, saved, session.requirement),
        buttons: EMAIL_CONFIRM_BUTTONS,
        config,
      }),
    ];
  }
  if (state === 'AWAITING_EMAIL') {
    const targetIds = getEffectiveTargetIds(session);
    return [
      makePromptReply({
        body: buildEmailPromptBody(
          targetIds,
          Boolean(session.includeInterviewSlots),
          session.preferredInterviewSlot,
          session.requirement,
        ),
        text: buildEmailPromptText(
          targetIds,
          Boolean(session.includeInterviewSlots),
          session.preferredInterviewSlot,
          session.requirement,
        ),
        buttons: NAV_BUTTONS,
        config,
      }),
    ];
  }
  if (state === 'AWAITING_EMAIL_OTP') {
    return [
      buildEmailOtpPromptReply({
        email: session.pendingOtpEmail || session.savedEmail || '',
        purpose: 'primary',
      }),
    ];
  }
  if (state === 'AWAITING_EXTRA_EMAILS') {
    const saved = String(session.savedEmail || config?.savedClientEmail || '').trim().toLowerCase();
    return [
      makePromptReply({
        body: buildExtraEmailsPromptBody(saved, { includeTextOptions: false }),
        text: buildExtraEmailsPromptText(saved),
        buttons: EXTRA_EMAILS_BUTTONS,
        config,
      }),
    ];
  }
  if (state === 'AWAITING_SPECIFIC_INSTRUCTIONS') {
    return [
      makePromptReply({
        body: buildSpecificInstructionsBody({ includeTextOptions: false }),
        text: buildSpecificInstructionsText(),
        buttons: SPECIFIC_INSTRUCTIONS_BUTTONS,
        config,
      }),
    ];
  }
  if (state === 'AWAITING_SUPPORT_QUERY') {
    const supportBody = "🆘 Please share your question below, and I'll pass it straight to our team.";
    return [
      makePromptReply({
        body: supportBody,
        text: withNav(supportBody),
        buttons: NAV_BUTTONS,
      }),
    ];
  }

  return buildMenuEntry(config, activeCandidates).replies;
}

function buildCvDeliveryResult({
  selectedIds,
  candidates,
  requirement,
  existingMatchedIds = [],
  existingSelectedIds = [],
  allowedCandidateIds = null,
  snapshotPage = 0,
  navHistory = [],
  maxProfiles = 10,
  primaryWakeWord = 'edgeexa',
  config = {},
  inActiveSession = false,
}) {
  const candidateMap = new Map(
    (Array.isArray(candidates) ? candidates : []).map((c) => [
      String(c.candidateId).toUpperCase(),
      c,
    ]),
  );
  const allowedIdSet = Array.isArray(allowedCandidateIds)
    ? new Set(allowedCandidateIds.map((id) => String(id).toUpperCase()))
    : null;

  const replies = [];
  const sentImageIds = [];
  const notFoundIds = [];
  const cappedIds = selectedIds.slice(0, maxProfiles);
  const skippedOverLimitCount = Math.max(0, selectedIds.length - cappedIds.length);

  for (const id of cappedIds) {
    const candidate = candidateMap.get(id);
    if (!candidate || candidate.active === false || (allowedIdSet && !allowedIdSet.has(id))) {
      notFoundIds.push(id);
      continue;
    }

    if (isSafeHttpsUrl(candidate.cvImageUrl)) {
      sentImageIds.push(id);
      replies.push(
        {
          type: 'image',
          candidateId: id,
          url: candidate.cvImageUrl.trim(),
        },
        {
          type: 'text',
          text: buildCandidateImageCaption(candidate),
        },
      );
    } else {
      // Auto-generated Profile Snapshot fallback when no manual snapshot image is uploaded.
      sentImageIds.push(id);
      replies.push(
        {
          type: 'generated_snapshot',
          candidateId: id,
        },
        {
          type: 'text',
          text: buildCandidateImageCaption(candidate),
        },
      );
    }
  }

  const deliveredIds = [...sentImageIds];
  if (deliveredIds.length === 0) {
    if (inActiveSession) {
      const sourcePoolIds = allowedIdSet
        ? Array.isArray(existingMatchedIds)
          ? existingMatchedIds
          : []
        : Array.isArray(existingMatchedIds) && existingMatchedIds.length > 0
          ? existingMatchedIds
          : candidates.filter((c) => c && c.active !== false).map((c) => c.candidateId);
      const poolIds = sourcePoolIds
        .filter((id) => {
          const cand = candidateMap.get(String(id).toUpperCase());
          return cand && cand.active !== false;
        })
        .slice(0, 6);
      const validHint =
        poolIds.length > 0
          ? `Available Profile IDs: ${poolIds.map((id) => `*${shortCandidateId(id)}*`).join(', ')}.\n\n_Reply with a valid Profile ID (or *all* to view every profile shown)._`
          : '_No active profiles are currently available._';
      const invalidBody = `⚠️ I couldn't find an active profile for *${notFoundIds.join(', ')}*.\n\n${validHint}`;
      return {
        found: false,
        replies: [
          makePromptReply({
            body: invalidBody,
            text: withNav(invalidBody),
            buttons: NAV_BUTTONS,
            config,
          }),
        ],
        lead: null,
      };
    }

    const hint = config?.isGroupSession
      ? '_Tag me in this group to explore our bench profiles._'
      : `_Send *${primaryWakeWord}*) to explore our bench profiles._`;
    return {
      found: false,
      replies: [
        {
          type: 'text',
          text: withNav(`⚠️ I couldn't find an active profile for *${notFoundIds.join(', ')}*.\n\n${hint}`),
        },
      ],
      lead: null,
    };
  }

  const combinedSelected = [
    ...new Set([...(Array.isArray(existingSelectedIds) ? existingSelectedIds : []), ...deliveredIds]),
  ];
  const keptMatched =
    Array.isArray(existingMatchedIds) && existingMatchedIds.length > 0
      ? existingMatchedIds
      : deliveredIds;

  const summaryParts = [];
  if (sentImageIds.length > 0) {
    summaryParts.push(
      `✅ Profile${sentImageIds.length > 1 ? 's' : ''} shared for *${sentImageIds.join(', ')}*.`,
    );
  }
  if (notFoundIds.length > 0) {
    summaryParts.push(`⚠️ No active profile found for: ${notFoundIds.join(', ')}`);
  }
  if (skippedOverLimitCount > 0) {
    summaryParts.push(
      `ℹ️ Sent the first ${cappedIds.length} of ${selectedIds.length} profiles. Reply with specific Profile ID(s) to view the remaining ${skippedOverLimitCount}.`,
    );
  }
  // When 2+ profiles were shared in this turn (e.g. "All Profiles" or "101, 102"), ask the user
  // to shortlist specific ID(s) (or tap "All") before entering the interview/email step.
  if (deliveredIds.length >= 2) {
    const shortlistText = [
      ...summaryParts,
      '',
      buildShortlistPromptText(combinedSelected),
    ].join('\n');
    const shortlistBody = [
      ...summaryParts,
      '',
      buildShortlistPromptBody(combinedSelected, { includeTextOptions: false }),
    ].join('\n');

    replies.push(
      makePromptReply({
        body: shortlistBody,
        text: shortlistText,
        buttons: getShortlistButtons(combinedSelected),
        config,
      }),
    );

    return {
      found: true,
      nextSession: {
        ...emptySession(),
        state: 'AWAITING_SHORTLIST',
        requirement: requirement || emptyRequirement(),
        matchedCandidateIds: keptMatched,
        snapshotPage: Number.isInteger(snapshotPage) && snapshotPage > 0 ? snapshotPage : 0,
        selectedCandidateIds: combinedSelected,
        emailTargetIds: [],
        navHistory,
      },
      replies,
      lead: {
        type: 'CV_REQUEST',
        requirement: requirement || emptyRequirement(),
        candidateIds: deliveredIds,
        queryText: '',
      },
    };
  }

  const closingText = [...summaryParts, '', buildPostCvOptionsText(combinedSelected, keptMatched)].join('\n');
  const closingBody = [
    ...summaryParts,
    '',
    buildPostCvOptionsBody(combinedSelected, keptMatched, { includeTextOptions: false }),
  ].join('\n');

  replies.push(
    makePromptReply({
      body: closingBody,
      text: closingText,
      buttons: getPostCvButtons(keptMatched),
      config,
    }),
  );

  return {
    found: true,
    nextSession: {
      ...emptySession(),
      state: 'AWAITING_INTERVIEW_PROMPT',
      requirement: requirement || emptyRequirement(),
      matchedCandidateIds: keptMatched,
      snapshotPage: Number.isInteger(snapshotPage) && snapshotPage > 0 ? snapshotPage : 0,
      selectedCandidateIds: combinedSelected,
      emailTargetIds: combinedSelected,
      navHistory,
    },
    replies,
    lead: {
      type: 'CV_REQUEST',
      requirement: requirement || emptyRequirement(),
      candidateIds: deliveredIds,
      queryText: '',
    },
  };
}

function collectKnownModules(candidates) {
  const modules = [];
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (!c || c.active === false) continue;
    if (Array.isArray(c.modules)) {
      modules.push(...c.modules);
    }
  }
  return modules;
}

function buildSnapshotResponse({
  matchedCandidates,
  requirement = null,
  navHistory = [],
  page = 0,
  config = {},
}) {
  const matchedIds = matchedCandidates.map((c) => c.candidateId);
  const pageInfo = computeSnapshotPageInfo(matchedCandidates.length, page, SNAPSHOT_PAGE_SIZE);
  const platformLabel = formatPlatformLabel(matchedCandidates) || 'Tech';
  const heading = `Available ${platformLabel} Professionals`;

  return {
    nextSession: {
      ...emptySession(),
      state: 'AWAITING_NEXT_ACTION',
      requirement: requirement || emptyRequirement(),
      matchedCandidateIds: matchedIds,
      snapshotPage: pageInfo.page,
      selectedCandidateIds: [],
      navHistory,
    },
    replies: [
      {
        type: 'full_list_image',
        heading,
        candidateIds: matchedIds,
        page: pageInfo.page,
        pageSize: pageInfo.pageSize,
      },
      makeSnapshotPromptReply(matchedCandidates, {
        requirement,
        page: pageInfo.page,
        pageSize: pageInfo.pageSize,
        config,
      }),
    ],
    lead: null,
  };
}

function runRequirementSearch({ parsedReq, candidates, config, navHistory = [] }) {
  const matches = matchCandidates(candidates, parsedReq, {
    limit: config.maxProfilesPerSearch || 10,
  });

  if (matches.length === 0) {
    return {
      nextSession: {
        ...emptySession(),
        state: 'AWAITING_NO_MATCH_ACTION',
        requirement: parsedReq,
        matchedCandidateIds: [],
        snapshotPage: 0,
        navHistory,
      },
      replies: [
        makePromptReply({
          body: buildNoMatchBody(parsedReq, { includeTextOptions: false }),
          text: buildNoMatchText(parsedReq),
          buttons: NO_MATCH_BUTTONS,
          config,
        }),
      ],
      lead: {
        type: 'NO_MATCH_REQUIREMENT',
        requirement: parsedReq,
        candidateIds: [],
        queryText: '',
      },
    };
  }

  return buildSnapshotResponse({
    matchedCandidates: matches.map((m) => m.candidate),
    requirement: parsedReq,
    navHistory,
    page: 0,
    config,
  });
}

function buildEmailStep({
  current,
  targetIds,
  includeInterviewSlots,
  preferredInterviewSlot = '',
  wantsCalendarInvite = null,
  savedClientEmail = '',
  config = {},
}) {
  const cleanSaved = String(savedClientEmail || '').trim().toLowerCase();
  if (cleanSaved) {
    return {
      nextSession: {
        ...current,
        state: 'AWAITING_EMAIL_CONFIRM',
        emailTargetIds: targetIds,
        includeInterviewSlots,
        preferredInterviewSlot,
        wantsCalendarInvite,
        savedEmail: cleanSaved,
        navHistory: pushHistory(current, 'AWAITING_EMAIL_CONFIRM'),
      },
      replies: [
        makePromptReply({
          body: buildEmailConfirmBody(targetIds, cleanSaved, current.requirement, {
            includeTextOptions: false,
          }),
          text: buildEmailConfirmText(targetIds, cleanSaved, current.requirement),
          buttons: EMAIL_CONFIRM_BUTTONS,
          config,
        }),
      ],
      lead: null,
    };
  }
  return {
    nextSession: {
      ...current,
      state: 'AWAITING_EMAIL',
      emailTargetIds: targetIds,
      includeInterviewSlots,
      preferredInterviewSlot,
      wantsCalendarInvite,
      savedEmail: '',
      navHistory: pushHistory(current, 'AWAITING_EMAIL'),
    },
    replies: [
      makePromptReply({
        body: buildEmailPromptBody(
          targetIds,
          includeInterviewSlots,
          preferredInterviewSlot,
          current.requirement,
        ),
        text: buildEmailPromptText(
          targetIds,
          includeInterviewSlots,
          preferredInterviewSlot,
          current.requirement,
        ),
        buttons: NAV_BUTTONS,
        config,
      }),
    ],
    lead: null,
  };
}

function buildExtraEmailsStep({ current, clientEmail, targetIds, config = {} }) {
  return {
    nextSession: {
      ...current,
      state: 'AWAITING_EXTRA_EMAILS',
      emailTargetIds: targetIds,
      savedEmail: clientEmail,
      extraEmails: [],
      navHistory: pushHistory(current, 'AWAITING_EXTRA_EMAILS'),
    },
    replies: [
      makePromptReply({
        body: buildExtraEmailsPromptBody(clientEmail, { includeTextOptions: false }),
        text: buildExtraEmailsPromptText(clientEmail),
        buttons: EXTRA_EMAILS_BUTTONS,
        config,
      }),
    ],
    lead: null,
  };
}

function startEmailOrSlotFlow({
  current,
  targetIds,
  includeInterviewSlots,
  savedClientEmail = '',
  config = {},
}) {
  if (includeInterviewSlots) {
    return {
      nextSession: {
        ...current,
        state: 'AWAITING_INTERVIEW_SLOT',
        emailTargetIds: targetIds,
        includeInterviewSlots: true,
        preferredInterviewSlot: '',
        wantsCalendarInvite: null,
        navHistory: pushHistory(current, 'AWAITING_INTERVIEW_SLOT'),
      },
      replies: [
        makePromptReply({
          body: buildInterviewSlotPromptBody(targetIds),
          text: buildInterviewSlotPromptText(targetIds),
          buttons: NAV_BUTTONS,
          config,
        }),
      ],
      lead: null,
    };
  }
  return buildEmailStep({
    current,
    targetIds,
    includeInterviewSlots: false,
    preferredInterviewSlot: '',
    wantsCalendarInvite: null,
    savedClientEmail,
    config,
  });
}

/**
 * Pure state-machine transition handler implementing the EdgeExa WhatsApp flowchart
 * with tag-only group triggering, navHistory exact Previous Menu restoration,
 * clear session extend confirmations, 2+ interview slot capture, calendar invite prompt,
 * and extra CC email collection.
 */
export function handleBotMessage({ session, text, candidates, config }) {
  const rawCurrent = session?.state ? session : emptySession();
  const current = {
    ...rawCurrent,
    pausedUntil: rawCurrent.pausedUntil || null,
    pendingResumeChoice: false,
    extendCount: Number(rawCurrent.extendCount) > 0 ? Number(rawCurrent.extendCount) : 0,
  };
  const nowMs = Number(config?.nowMs) || Date.now();
  const isPaused = Boolean(
    rawCurrent.pausedUntil && new Date(rawCurrent.pausedUntil).getTime() > nowMs,
  );
  const clean = normalizeText(text);
  const lower = clean
    .toLowerCase()
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const menuChoiceNoDots = lower.replace(/\.+$/, '').trim();
  const menuChoice = menuChoiceNoDots.includes('(')
    ? menuChoiceNoDots
    : menuChoiceNoDots.replace(/\)+$/, '').trim();
  const wakeWords =
    Array.isArray(config?.wakeWords) && config.wakeWords.length > 0
      ? config.wakeWords
      : ['hi', 'edgeexa', 'edgexa'];
  const primaryWakeWord = wakeWords[0] ;
  const knownModules = collectKnownModules(candidates);
  const hasWakeWord = matchesWakeWord(clean, wakeWords);
  const activeCandidates = (Array.isArray(candidates) ? candidates : []).filter(
    (c) => c && c.active !== false,
  );

  // When no session is active, silently ignore un-triggered messages.
  if (current.state === 'NEW' && !config?.groupTriggered && !config?.dmTriggered && !hasWakeWord) {
    return {
      ignore: true,
      nextSession: null,
      replies: [],
      lead: null,
    };
  }

  // Handle session extend/close commands in any active state.
  // On extend, immediately re-show the current step's prompt text so there is zero confusion.
  // Bare conversational words ("continue", "keep going", "stay") and bare minutes (5–30)
  // are only treated as extend commands after the 1-minute expiry warning has fired.
  if (current.state !== 'NEW') {
    const allowBareMinutes =
      Boolean(current.warnedAt) &&
      current.state !== 'AWAITING_SUPPORT_QUERY' &&
      current.state !== 'AWAITING_SPECIFIC_INSTRUCTIONS';
    const allowBareExtendWords = allowBareMinutes;
    const allowBareZeroClose =
      current.state !== 'MAIN_MENU' && current.state !== 'GROUP_MENU';
    const extendOpts = { allowBareMinutes, allowBareZeroClose, allowBareExtendWords };
    const extendCmd =
      parseExtendCommand(clean, extendOpts) ||
      (!config?.isGroupSession && hasWakeWord
        ? parseExtendCommand(stripWakePhrase(clean, wakeWords), extendOpts)
        : null);
    if (extendCmd?.action === 'extend') {
      if (!config?.isGroupSession && current.extendCount >= MAX_DM_SESSION_EXTENSIONS) {
        return {
          nextSession: current,
          preserveWarning: Boolean(current.warnedAt),
          preserveExpiry: true,
          replies: [
            {
              type: 'text',
              text: '⚠️ This session has already been extended once. Please continue with your current step, or reply *end* to end the session.',
            },
          ],
          lead: null,
        };
      }
      const nextSession = { ...current, extendCount: current.extendCount + 1 };
      const currentPromptReplies = renderStateReplies(nextSession, activeCandidates, config, {
        includeImages: false,
      });
      const confirmHeader = `✅ *Session extended by ${extendCmd.minutes} minutes.* Picking up right where we left off:`;
      return {
        nextSession,
        extendSessionMinutes: extendCmd.minutes,
        replies: prependHeaderToReplies(confirmHeader, currentPromptReplies),
        lead: null,
      };
    }
    if (extendCmd?.action === 'close') {
      return {
        nextSession: emptySession(),
        replies: [{ type: 'text', text: buildClosingFooter(primaryWakeWord, config) }],
        lead: null,
      };
    }
    if (extendCmd?.action === 'invalid_extend') {
      if (!config?.isGroupSession && current.extendCount >= MAX_DM_SESSION_EXTENSIONS) {
        return {
          nextSession: current,
          preserveWarning: Boolean(current.warnedAt),
          preserveExpiry: true,
          replies: [
            {
              type: 'text',
              text: '⚠️ This session has already been extended once. Please continue with your current step, or reply *end* to end the session.',
            },
          ],
          lead: null,
        };
      }
      return {
        nextSession: current,
        preserveWarning: Boolean(current.warnedAt),
        replies: [
          {
            type: 'text',
            text: '⚠️ Please reply with a number between *5* and *30* minutes to extend your session _(e.g. *10* or *15*)_, or reply *end* to end it.',
          },
        ],
        lead: null,
      };
    }
  }

  // Global pause / restart / resume controls on any active session (Group & DM).
  if (current.state !== 'NEW' && isPauseCommand(lower)) {
    const pauseUntil = new Date(nowMs + DEFAULT_PAUSE_MINUTES * 60 * 1000);
    const resumeHint = config?.isGroupSession
      ? 'send *hi @bot* or tap *Resume Now*'
      : `send *${primaryWakeWord}* or tap *Resume Now*`;
    const bodyText = `⏸️ Session paused for *${DEFAULT_PAUSE_MINUTES} minutes* — take your time!\nWhenever you're ready, ${resumeHint} to continue right where you left off.`;
    const fallbackText = [
      bodyText,
      '',
      '• Reply *resume* to continue now',
      '• Reply *end* to close this session',
    ].join('\n');
    return {
      nextSession: {
        ...current,
        pausedUntil: pauseUntil,
        pendingResumeChoice: false,
      },
      pauseSessionMinutes: DEFAULT_PAUSE_MINUTES,
      replies: [
        {
          type: 'reply_buttons',
          text: fallbackText,
          body: bodyText,
          buttons: [
            { id: 'resume', text: '↩️ Resume Now' },
            { id: 'end', text: '❌ Exit' },
          ],
        },
      ],
      lead: null,
    };
  }

  if (current.state !== 'NEW' && isRestartCommand(lower)) {
    return buildMenuEntry(config, activeCandidates);
  }

  if (current.state !== 'NEW' && isResumeCommand(lower)) {
    const restored = { ...current, pausedUntil: null, pendingResumeChoice: false };
    const currentPromptReplies = renderStateReplies(restored, activeCandidates, config, {
      includeImages: false,
    });
    const header = isPaused
      ? '👋 Welcome back! Resuming right where we left off:'
      : '👋 Resuming right where we left off:';
    return {
      nextSession: restored,
      replies: prependHeaderToReplies(header, currentPromptReplies),
      lead: null,
    };
  }

  // Global navigation controls on every non-welcome state: back | menu | end
  if (current.state !== 'NEW' && current.state !== 'MAIN_MENU' && current.state !== 'GROUP_MENU') {
    if (
      lower === '0' ||
      lower === 'end' ||
      lower === 'end session' ||
      lower === 'abort' ||
      lower === 'abort session'
    ) {
      return {
        nextSession: emptySession(),
        replies: [{ type: 'text', text: buildClosingFooter(primaryWakeWord, config) }],
        lead: null,
      };
    }
    if (lower === 'menu' || lower === 'main menu' || lower === 'home' || lower === 'start over') {
      return buildMenuEntry(config, activeCandidates);
    }
    if (
      lower === 'back' ||
      lower === 'prev' ||
      lower === 'previous' ||
      lower === 'previous menu' ||
      lower === 'go back'
    ) {
      const history = Array.isArray(current.navHistory) ? [...current.navHistory] : [];
      const prev = history.pop();
      if (!prev || !prev.state || prev.state === 'NEW') {
        return buildMenuEntry(config, activeCandidates);
      }
      const restored = {
        ...emptySession(),
        ...prev,
        navHistory: history,
      };
      return {
        nextSession: restored,
        replies: renderStateReplies(restored, activeCandidates, config, { includeImages: true }),
        lead: null,
      };
    }
  }

  // Active group session + bare @bot mention (no extra text): gently re-show current step
  // (or welcome back if paused).
  if (current.state !== 'NEW' && config?.isGroupSession && config?.groupTriggered && !clean) {
    const restored = { ...current, pausedUntil: null, pendingResumeChoice: false };
    const currentPromptReplies = renderStateReplies(restored, activeCandidates, config, {
      includeImages: false,
    });
    const header = isPaused
      ? '👋 Welcome back! Resuming right where we left off:'
      : "👋 I'm right here! Continuing where you left off:";
    return {
      nextSession: restored,
      replies: prependHeaderToReplies(header, currentPromptReplies),
      lead: null,
    };
  }

  // Active session + wake word / greeting ("hi edgeexa" or "hi @bot"):
  // - If paused -> auto-resume right where the user left off.
  // - If actively mid-session (not on menu) -> ask Resume vs Start Fresh instead of silently wiping state.
  // - One-shot requirement after wake word still runs a fresh search directly.
  const isWakeReentryInDm =
    current.state !== 'NEW' &&
    !config?.isGroupSession &&
    (hasWakeWord || isSimpleGreeting(clean)) &&
    current.state !== 'AWAITING_SUPPORT_QUERY' &&
    current.state !== 'AWAITING_SPECIFIC_INSTRUCTIONS' &&
    current.state !== 'AWAITING_INTERVIEW_SLOT' &&
    current.state !== 'AWAITING_CALENDAR_INVITE' &&
    current.state !== 'AWAITING_EMAIL_CONFIRM' &&
    current.state !== 'AWAITING_EMAIL' &&
    current.state !== 'AWAITING_EMAIL_OTP' &&
    current.state !== 'AWAITING_EXTRA_EMAILS';

  const strippedForGroupCheck = hasWakeWord ? stripWakePhrase(clean, wakeWords) : clean;
  const isGreetingReentryInGroup =
    current.state !== 'NEW' &&
    config?.isGroupSession &&
    config?.groupTriggered &&
    (isSimpleGreeting(clean) ||
      (hasWakeWord && (!strippedForGroupCheck || isSimpleGreeting(strippedForGroupCheck))));

  if (isWakeReentryInDm || isGreetingReentryInGroup) {
    const afterWake = hasWakeWord ? stripWakePhrase(clean, wakeWords) : clean;
    const oneShotReq = afterWake
      ? parseRequirementInput(afterWake, { knownModules, knownOnly: true })
      : null;
    if (oneShotReq) {
      return runRequirementSearch({
        parsedReq: oneShotReq,
        candidates: activeCandidates,
        config,
        navHistory: [],
      });
    }

    if (isPaused) {
      const restored = { ...current, pausedUntil: null, pendingResumeChoice: false };
      const currentPromptReplies = renderStateReplies(restored, activeCandidates, config, {
        includeImages: false,
      });
      return {
        nextSession: restored,
        replies: prependHeaderToReplies(
          '👋 Welcome back! Resuming right where we left off:',
          currentPromptReplies,
        ),
        lead: null,
      };
    }

    if (current.state !== 'MAIN_MENU' && current.state !== 'GROUP_MENU') {
      const stepLabel = STEP_DISPLAY_LABELS[current.state] || 'your current step';
      const greeting = getTimeGreeting({ phoneDigits: config?.senderPhone || '', nowMs });
      const restored = { ...current, pausedUntil: null, pendingResumeChoice: false };
      const currentPromptReplies = renderStateReplies(restored, activeCandidates, config, {
        includeImages: false,
      });
      return {
        nextSession: restored,
        replies: prependHeaderToReplies(
          `👋 ${greeting}! You're currently on *${stepLabel}*:`,
          currentPromptReplies,
        ),
        lead: null,
      };
    }

    return buildMenuEntry(config, activeCandidates);
  }

  // Fresh entry handler (NEW session only).
  if (current.state === 'NEW') {
    const afterWake = hasWakeWord ? stripWakePhrase(clean, wakeWords) : clean;

    const oneShotReq = parseRequirementInput(afterWake, { knownModules, knownOnly: true });
    if (oneShotReq) {
      return runRequirementSearch({
        parsedReq: oneShotReq,
        candidates: activeCandidates,
        config,
        navHistory: [],
      });
    }

    return buildMenuEntry(config, activeCandidates);
  }

  // Clear pausedUntil when user sends a direct step reply while paused.
  if (isPaused) {
    current.pausedUntil = null;
  }

  // Only allow employee ID lookup after a bench snapshot or search result is displayed,
  // strictly scoped to the profiles shown in matchedCandidateIds.
  const canLookupCandidateId =
    current.state === 'AWAITING_NEXT_ACTION' ||
    current.state === 'AWAITING_INTERVIEW_PROMPT';
  const directRequestedIds = canLookupCandidateId
    ? extractCandidateIds(clean, { allowBareNumbers: true })
    : [];
  if (directRequestedIds.length > 0) {
    const matchedIds = Array.isArray(current.matchedCandidateIds)
      ? current.matchedCandidateIds
      : [];
    const result = buildCvDeliveryResult({
      selectedIds: directRequestedIds,
      candidates: activeCandidates,
      requirement: current.requirement,
      existingMatchedIds: matchedIds,
      existingSelectedIds: current.selectedCandidateIds,
      allowedCandidateIds: matchedIds,
      snapshotPage: current.snapshotPage || 0,
      navHistory: pushHistory(current, 'AWAITING_INTERVIEW_PROMPT'),
      maxProfiles: config.maxProfilesPerSearch || 10,
      primaryWakeWord,
      config,
      inActiveSession: true,
    });
    if (result.found) {
      return {
        nextSession: result.nextSession,
        replies: result.replies,
        lead: result.lead,
      };
    }
    return {
      nextSession: {
        ...current,
        navHistory: pushHistory(current, current.state, { allowSameState: true }),
      },
      replies: result.replies,
      lead: null,
    };
  }

  // Greeting / menu reset (note: "0" / "end" is handled as end session on non-welcome states above).
  if (isGreetingOrReset(clean)) {
    return buildMenuEntry(config, activeCandidates);
  }

  // Group 1st Welcome Menu
  if (current.state === 'GROUP_MENU') {
    if (
      menuChoice === '1' ||
      /^(?:all|full(?:\s+list)?|list|snapshot|snapshots|(?:view|all)\s+bench(?:\s+profiles?)?|available(?:\s+profiles?|\s+list|\s+professionals?)?|bench(?:\s+profiles?|\s+snapshot|\s+list)?)$/i.test(
        lower,
      )
    ) {
      if (activeCandidates.length === 0) {
        return {
          nextSession: emptySession(),
          replies: [
            {
              type: 'text',
              text: `⚠️ There are currently no active profiles assigned to this group.\n\n${buildClosingFooter(primaryWakeWord, config)}`,
            },
          ],
          lead: null,
        };
      }
      return buildSnapshotResponse({
        matchedCandidates: activeCandidates,
        requirement: null,
        navHistory: pushHistory(current, 'AWAITING_NEXT_ACTION'),
        page: 0,
        config,
      });
    }

    if (
      menuChoice === '2' ||
      /^(?:(?:share\s+)?specific(?:\s+requirement|\s+need|\s+profile)?|requirement|need|search|filter|explore)$/i.test(
        lower,
      )
    ) {
      return {
        nextSession: {
          ...emptySession(),
          state: 'AWAITING_REQUIREMENT',
          navHistory: pushHistory(current, 'AWAITING_REQUIREMENT'),
        },
        replies: [
          makePromptReply({
            body: buildRequirementPromptBody(),
            text: buildRequirementPromptText(),
            buttons: NAV_BUTTONS,
            config,
          }),
        ],
        lead: null,
      };
    }

    if (extractCandidateIds(clean, { allowBareNumbers: true }).length > 0) {
      const idWarnPrefix = '⚠️ Please choose option *1* or *2* first before entering a Profile ID.';
      return {
        nextSession: current,
        replies: [
          makePromptReply({
            body: `${idWarnPrefix}\n\n${buildGroupMenuButtonBody(config.groupMenuMessage, activeCandidates)}`,
            text: `${idWarnPrefix}\n\n${buildGroupMenuText(config.groupMenuMessage, activeCandidates)}`,
            buttons: GROUP_MENU_BUTTONS,
            config,
          }),
        ],
        lead: null,
      };
    }

    return {
      nextSession: current,
      replies: [
        makePromptReply({
          body: buildGroupMenuButtonBody(config.groupMenuMessage, activeCandidates),
          text: buildGroupMenuText(config.groupMenuMessage, activeCandidates),
          buttons: GROUP_MENU_BUTTONS,
          config,
        }),
      ],
      lead: null,
    };
  }

  // DM 1st Welcome Menu
  if (current.state === 'MAIN_MENU') {
    if (menuChoice === '1' || matchesPositiveKeyword(lower, 'explore|profile|profiles')) {
      return {
        nextSession: {
          ...emptySession(),
          state: 'AWAITING_REQUIREMENT',
          navHistory: pushHistory(current, 'AWAITING_REQUIREMENT'),
        },
        replies: [
          makePromptReply({
            body: buildRequirementPromptBody(),
            text: buildRequirementPromptText(),
            buttons: NAV_BUTTONS,
          }),
        ],
        lead: null,
      };
    }

    if (menuChoice === '2' || matchesPositiveKeyword(lower, 'contact|representative')) {
      return {
        nextSession: emptySession(),
        replies: [{ type: 'text', text: buildContactUsText(config.rep, primaryWakeWord, config) }],
        lead: {
          type: 'CONTACT_US',
          requirement: emptyRequirement(),
          candidateIds: [],
          queryText: '',
        },
      };
    }

    if (menuChoice === '3' || matchesPositiveKeyword(lower, 'help|support')) {
      const supportBody = "🆘 Please share your question below, and I'll pass it straight to our team.";
      return {
        nextSession: {
          ...emptySession(),
          state: 'AWAITING_SUPPORT_QUERY',
          navHistory: pushHistory(current, 'AWAITING_SUPPORT_QUERY'),
        },
        replies: [
          makePromptReply({
            body: supportBody,
            text: withNav(supportBody),
            buttons: NAV_BUTTONS,
          }),
        ],
        lead: null,
      };
    }

    const isIdOnlyAttempt = extractCandidateIds(clean, { allowBareNumbers: true }).length > 0;
    const retryIntro = isIdOnlyAttempt
      ? '⚠️ Profile IDs can only be requested after viewing matching profiles. Please choose an option below:'
      : "⚠️ I didn't catch that option. Please choose an option below:";
    return {
      nextSession: current,
      replies: [
        makePromptReply({
          body: retryIntro,
          text: [
            retryIntro,
            '1. 🔍 *Explore Bench Profiles*',
            '2. 📞 *Speak with a Representative*',
            '3. 🆘 *Help & Support*',
          ].join('\n'),
          buttons: MAIN_MENU_BUTTONS,
        }),
      ],
      lead: null,
    };
  }

  // Specific Requirement input -> Snapshot PNG
  if (current.state === 'AWAITING_REQUIREMENT') {
    if (
      extractCandidateIds(clean, { allowBareNumbers: true }).length > 0 &&
      !parseRequirementInput(text, { knownModules, knownOnly: true })
    ) {
      const idHint = config?.isGroupSession
        ? '⚠️ Profile IDs can only be selected after viewing the bench profiles or search results. Please share your requirement below, or tap *Main Menu* and choose *List All Bench Profiles*.'
        : '⚠️ Profile IDs can only be selected after viewing matching profiles. Please share your requirement below first.';
      return {
        nextSession: current,
        replies: [
          makePromptReply({
            body: `${idHint}\n\n${buildRequirementPromptBody()}`,
            text: `${idHint}\n\n${buildRequirementPromptText()}`,
            buttons: NAV_BUTTONS,
            config,
          }),
        ],
        lead: null,
      };
    }

    const parsedReq = parseRequirementInput(text, { knownModules });
    if (!parsedReq) {
      const reqWarn = '⚠️ I couldn\'t identify the requirement details. Please include a platform, module, experience, or role.';
      return {
        nextSession: current,
        replies: [
          makePromptReply({
            body: `${reqWarn}\n\n${buildRequirementPromptBody()}`,
            text: `${reqWarn}\n\n${buildRequirementPromptText()}`,
            buttons: NAV_BUTTONS,
            config,
          }),
        ],
        lead: null,
      };
    }

    return runRequirementSearch({
      parsedReq,
      candidates: activeCandidates,
      config,
      navHistory: pushHistory(current, 'AWAITING_NEXT_ACTION'),
    });
  }

  // No-match menu
  if (current.state === 'AWAITING_NO_MATCH_ACTION') {
    if (
      menuChoice === '1' ||
      menuChoice === '2' ||
      matchesPositiveKeyword(lower, 'email|send|assist|assistance|share')
    ) {
      return buildEmailStep({
        current: {
          ...current,
          matchedCandidateIds: [],
          selectedCandidateIds: [],
          emailTargetIds: [],
        },
        targetIds: [],
        includeInterviewSlots: false,
        preferredInterviewSlot: '',
        wantsCalendarInvite: null,
        savedClientEmail: config?.savedClientEmail || '',
        config,
      });
    }
    return {
      nextSession: current,
      replies: [
        makePromptReply({
          body: buildNoMatchBody(current.requirement, { includeTextOptions: false }),
          text: withNav(
            'Please reply with *1* (or tap *Email Requirement*) to email this requirement to our account associate _(you will be added in CC • revert within *2 hours*)_.',
          ),
          buttons: NO_MATCH_BUTTONS,
          config,
        }),
      ],
      lead: null,
    };
  }

  // After snapshot PNG
  if (current.state === 'AWAITING_NEXT_ACTION') {
    const matchedIds = (current.matchedCandidateIds || []).map((id) => id.toUpperCase());
    const candidateMap = new Map(activeCandidates.map((c) => [c.candidateId.toUpperCase(), c]));
    const matchedList = matchedIds.map((id) => candidateMap.get(id)).filter(Boolean);
    const currentPageInfo = computeSnapshotPageInfo(matchedList.length, current.snapshotPage || 0, SNAPSHOT_PAGE_SIZE);

    if (
      lower === 'page_next' ||
      lower === 'next' ||
      lower === 'next page' ||
      /^next\s+\d+$/.test(lower) ||
      lower === 'more'
    ) {
      if (currentPageInfo.page + 1 < currentPageInfo.totalPages) {
        return buildSnapshotResponse({
          matchedCandidates: matchedList,
          requirement: current.requirement,
          navHistory: current.navHistory || [],
          page: currentPageInfo.page + 1,
          config,
        });
      }
      const endHint = `ℹ️ You are already on the last page _(Page ${currentPageInfo.totalPages}/${currentPageInfo.totalPages})_.`;
      return {
        nextSession: current,
        replies: [
          makePromptReply({
            body: `${endHint}\n\n${buildSnapshotBody(matchedList, { requirement: current.requirement, page: currentPageInfo.page, includeTextOptions: false })}`,
            text: `${endHint}\n\n${buildSnapshotCaption(matchedList, { requirement: current.requirement, page: currentPageInfo.page })}`,
            buttons: getSnapshotButtons({ totalCount: matchedList.length, page: currentPageInfo.page }),
            config,
          }),
        ],
        lead: null,
      };
    }

    if (
      lower === 'page_prev' ||
      lower === 'prev page' ||
      /^prev(?:ious)?\s+\d+$/.test(lower)
    ) {
      if (currentPageInfo.page > 0) {
        return buildSnapshotResponse({
          matchedCandidates: matchedList,
          requirement: current.requirement,
          navHistory: current.navHistory || [],
          page: currentPageInfo.page - 1,
          config,
        });
      }
      const firstHint = `ℹ️ You are already on Page 1 of ${currentPageInfo.totalPages}.`;
      return {
        nextSession: current,
        replies: [
          makePromptReply({
            body: `${firstHint}\n\n${buildSnapshotBody(matchedList, { requirement: current.requirement, page: 0, includeTextOptions: false })}`,
            text: `${firstHint}\n\n${buildSnapshotCaption(matchedList, { requirement: current.requirement, page: 0 })}`,
            buttons: getSnapshotButtons({ totalCount: matchedList.length, page: 0 }),
            config,
          }),
        ],
        lead: null,
      };
    }

    if (
      menuChoice === '2' ||
      /^(?:(?:share\s+)?specific(?:\s+requirement|\s+need)?|requirement|need|refine|search|filter)$/i.test(lower)
    ) {
      return {
        nextSession: {
          ...emptySession(),
          state: 'AWAITING_REQUIREMENT',
          navHistory: pushHistory(current, 'AWAITING_REQUIREMENT'),
        },
        replies: [
          makePromptReply({
            body: buildRequirementPromptBody(),
            text: buildRequirementPromptText(),
            buttons: NAV_BUTTONS,
            config,
          }),
        ],
        lead: null,
      };
    }

    if (
      menuChoice === '1' ||
      /^(?:all|send\s+all|all\s+profiles?(?:\s*\(\d+\))?|all\s+snapshots?(?:\s*\(\d+\))?|show\s+all|get\s+all|request\s+cv|all\s+cv|cv)$/i.test(
        lower,
      )
    ) {
      const allowedIds = matchedIds;
      if (allowedIds.length === 0) {
        return {
          nextSession: {
            ...emptySession(),
            state: 'AWAITING_REQUIREMENT',
            navHistory: pushHistory(current, 'AWAITING_REQUIREMENT'),
          },
          replies: [
            makePromptReply({
              body: buildRequirementPromptBody(),
              text: buildRequirementPromptText(),
              buttons: NAV_BUTTONS,
              config,
            }),
          ],
          lead: null,
        };
      }

      const result = buildCvDeliveryResult({
        selectedIds: allowedIds,
        candidates: activeCandidates,
        requirement: current.requirement,
        existingMatchedIds: allowedIds,
        existingSelectedIds: current.selectedCandidateIds,
        allowedCandidateIds: allowedIds,
        snapshotPage: currentPageInfo.page,
        navHistory: pushHistory(current, 'AWAITING_INTERVIEW_PROMPT'),
        maxProfiles: Math.min(allowedIds.length, MAX_ALL_SNAPSHOTS),
        primaryWakeWord,
        config,
        inActiveSession: true,
      });
      if (!result.found) {
        return { nextSession: current, replies: result.replies, lead: null };
      }
      return { nextSession: result.nextSession, replies: result.replies, lead: result.lead };
    }

    const visibleSlice = matchedList.slice(currentPageInfo.startIdx, currentPageInfo.endIdx);
    const firstId = shortCandidateId(visibleSlice[0]?.candidateId || matchedIds[0] || 'EMP-101');
    const retryBody = `Please reply with Profile ID(s) _(e.g. *${firstId}*)_ to view detailed Profile(s), or use the options below.`;
      const retryLines = [
        `Please reply with Profile ID(s) _(e.g. *${firstId}*)_ to view detailed Profile(s).`,
        ...(matchedList.length > 1 ? [`• *1* or *all* — view all ${matchedList.length} Profiles`] : []),
        '• *2* — List Specific Profiles',
      ];
      return {
        nextSession: current,
        replies: [
          makePromptReply({
            body: retryBody,
            text: withNav(retryLines.join('\n')),
            buttons: getSnapshotButtons({ totalCount: matchedList.length, page: currentPageInfo.page }),
            config,
          }),
        ],
        lead: null,
      };
  }

  // Shortlist selection after 2+ profiles are shared (user picks IDs like "102" / "102, 103" or taps "All").
  if (current.state === 'AWAITING_SHORTLIST') {
    const poolIds =
      Array.isArray(current.selectedCandidateIds) && current.selectedCandidateIds.length > 0
        ? current.selectedCandidateIds.map((id) => id.toUpperCase())
        : (current.matchedCandidateIds || []).map((id) => id.toUpperCase());
    const poolSet = new Set(poolIds);
    const matchedIds = Array.isArray(current.matchedCandidateIds) ? current.matchedCandidateIds : [];

    const wantsAllShortlist =
      /^(?:all(?:\s*\(\d+\))?|all\s+(?:profiles?|shortlist(?:ed)?)|shortlist\s+all)$/i.test(
        lower.replace(/\s+/g, ' ').trim(),
      );

    let chosenIds = [];
    let ignoredIds = [];
    if (wantsAllShortlist) {
      chosenIds = poolIds;
    } else {
      const requested = extractCandidateIds(clean, { allowBareNumbers: true });
      chosenIds = requested.filter((id) => poolSet.has(id));
      ignoredIds = requested.filter((id) => !poolSet.has(id));
    }

    if (chosenIds.length > 0) {
      const notes =
        ignoredIds.length > 0
          ? [`⚠️ Ignored invalid ID(s) not in the shared list: *${ignoredIds.join(', ')}*`, '']
          : [];
      const confirmLine = `✅ Shortlisted: *${chosenIds.join(', ')}*.`;
      return {
        nextSession: {
          ...current,
          state: 'AWAITING_INTERVIEW_PROMPT',
          selectedCandidateIds: chosenIds,
          emailTargetIds: chosenIds,
          navHistory: pushHistory(current, 'AWAITING_INTERVIEW_PROMPT'),
        },
        replies: [
          makePromptReply({
            body: [...notes, confirmLine, '', buildPostCvOptionsBody(chosenIds, matchedIds, { includeTextOptions: false })].join('\n'),
            text: [...notes, confirmLine, '', buildPostCvOptionsText(chosenIds, matchedIds)].join('\n'),
            buttons: getPostCvButtons(matchedIds),
            config,
          }),
        ],
        lead: null,
      };
    }

    const firstId = shortCandidateId(poolIds[0] || 'EMP-101');
    const secondId = poolIds[1] ? shortCandidateId(poolIds[1]) : '';
    const example = secondId ? `*${firstId}* or *${firstId}, ${secondId}*` : `*${firstId}*`;
    const retryBody = [
      `⚠️ Please reply with Profile ID(s) from the shared list (${poolIds.join(', ')}) — e.g. ${example}, or tap *All (${poolIds.length})*.`,
    ].join('\n');
    return {
      nextSession: current,
      replies: [
        makePromptReply({
          body: retryBody,
          text: withNav(retryBody),
          buttons: getShortlistButtons(poolIds),
          config,
        }),
      ],
      lead: null,
    };
  }

  // Post-snapshot follow-up
  if (current.state === 'AWAITING_INTERVIEW_PROMPT') {
    const selectedIds =
      Array.isArray(current.selectedCandidateIds) && current.selectedCandidateIds.length > 0
        ? current.selectedCandidateIds
        : current.matchedCandidateIds || [];
    const matchedIds = Array.isArray(current.matchedCandidateIds) ? current.matchedCandidateIds : [];

    const wantsClose =
      /\b(?:no|nope|nah|done|cancel|thanks|thank you|not now|not interested|later|skip)\b/i.test(lower);

    if (
      !wantsClose &&
      (menuChoice === '1' ||
        matchesPositiveKeyword(lower, 'yes|schedule|interview'))
    ) {
      if (selectedIds.length > 1) {
        return {
          nextSession: {
            ...current,
            state: 'AWAITING_INTERVIEW_TARGET',
            includeInterviewSlots: true,
            navHistory: pushHistory(current, 'AWAITING_INTERVIEW_TARGET'),
          },
          replies: [
            makePromptReply({
              body: buildInterviewTargetBody(selectedIds, true, { includeTextOptions: false }),
              text: buildInterviewTargetText(selectedIds, true),
              buttons: INTERVIEW_TARGET_BUTTONS,
              config,
            }),
          ],
          lead: null,
        };
      }
      return startEmailOrSlotFlow({
        current,
        targetIds: selectedIds,
        includeInterviewSlots: true,
        savedClientEmail: config?.savedClientEmail || '',
        config,
      });
    }

    if (
      !wantsClose &&
      (menuChoice === '2' || matchesPositiveKeyword(lower, 'email|only'))
    ) {
      if (selectedIds.length > 1) {
        return {
          nextSession: {
            ...current,
            state: 'AWAITING_INTERVIEW_TARGET',
            includeInterviewSlots: false,
            navHistory: pushHistory(current, 'AWAITING_INTERVIEW_TARGET'),
          },
          replies: [
            makePromptReply({
              body: buildInterviewTargetBody(selectedIds, false, { includeTextOptions: false }),
              text: buildInterviewTargetText(selectedIds, false),
              buttons: INTERVIEW_TARGET_BUTTONS,
              config,
            }),
          ],
          lead: null,
        };
      }
      return startEmailOrSlotFlow({
        current,
        targetIds: selectedIds,
        includeInterviewSlots: false,
        savedClientEmail: config?.savedClientEmail || '',
        config,
      });
    }

    if (
      matchedIds.length > 0 &&
      (menuChoice === '3' || matchesPositiveKeyword(lower, 'another|list|explore'))
    ) {
      const candidateMap = new Map(activeCandidates.map((c) => [c.candidateId.toUpperCase(), c]));
      const listToShow = matchedIds.map((id) => candidateMap.get(id.toUpperCase())).filter(Boolean);
      const pageInfo = computeSnapshotPageInfo(listToShow.length, current.snapshotPage || 0, SNAPSHOT_PAGE_SIZE);
      const platformLabel = formatPlatformLabel(listToShow) || 'Tech';
      const heading = 'List All Bench Profiles';
      const pageLine =
        pageInfo.totalPages > 1
          ? `📄 Showing *${pageInfo.rangeStart}–${pageInfo.rangeEnd}* of *${listToShow.length}* _(Page ${pageInfo.page + 1}/${pageInfo.totalPages})_\n`
          : '';
      const backBody = `${pageLine}🔁 Here are the bench profiles again. _(Shortlisted: ${selectedIds.join(', ')})_\n${
        listToShow.length > 1
          ? `Send another Profile ID _(e.g. *102*)_ to review, or tap *All Profiles (${listToShow.length})*.`
          : 'Send the Profile ID to review.'
      }`;
      const backText = withNav(
        [
          `${pageLine}🔁 Here are the bench profiles again. _(Shortlisted: ${selectedIds.join(', ')})_`,
          listToShow.length > 1
            ? 'Reply with another Profile ID _(e.g. *102*)_ to review, or *all*.'
            : 'Reply with the Profile ID to review.',
        ].join('\n'),
      );
      return {
        nextSession: {
          ...current,
          state: 'AWAITING_NEXT_ACTION',
          snapshotPage: pageInfo.page,
          navHistory: pushHistory(current, 'AWAITING_NEXT_ACTION'),
        },
        replies: [
          {
            type: 'full_list_image',
            heading,
            candidateIds: listToShow.map((c) => c.candidateId),
            page: pageInfo.page,
            pageSize: pageInfo.pageSize,
          },
          makePromptReply({
            body: backBody,
            text: backText,
            buttons: getSnapshotButtons({ totalCount: listToShow.length, page: pageInfo.page }),
            config,
          }),
        ],
        lead: null,
      };
    }

    if (wantsClose) {
      return {
        nextSession: emptySession(),
        replies: [{ type: 'text', text: buildClosingFooter(primaryWakeWord, config) }],
        lead: null,
      };
    }

    return {
      nextSession: current,
      replies: [
        makePromptReply({
          body: buildPostCvOptionsBody(selectedIds, matchedIds, { includeTextOptions: false }),
          text: buildPostCvOptionsText(selectedIds, matchedIds),
          buttons: getPostCvButtons(matchedIds),
          config,
        }),
      ],
      lead: null,
    };
  }

  // Choose All vs Specific shortlisted profile(s)
  if (current.state === 'AWAITING_INTERVIEW_TARGET') {
    const poolIds =
      Array.isArray(current.selectedCandidateIds) && current.selectedCandidateIds.length > 0
        ? current.selectedCandidateIds
        : current.matchedCandidateIds || [];
    const poolSet = new Set(poolIds.map((id) => id.toUpperCase()));

    const mentionsAllNegated = isNegatedWord(lower, 'all');
    const explicitChosenIds = extractCandidateIds(clean, { allowBareNumbers: true }).filter((id) =>
      poolSet.has(id),
    );
    const inlinePoolIds = [];
    if (explicitChosenIds.length === 0) {
      for (const m of clean.matchAll(/\b(\d{3,6})\b/g)) {
        const candidateId = `EMP-${m[1]}`;
        if (poolSet.has(candidateId) && !inlinePoolIds.includes(candidateId)) {
          inlinePoolIds.push(candidateId);
        }
      }
    }
    const chosenIds = explicitChosenIds.length > 0 ? explicitChosenIds : inlinePoolIds;
    if (chosenIds.length > 0 && (mentionsAllNegated || !matchesPositiveKeyword(lower, 'all'))) {
      return startEmailOrSlotFlow({
        current,
        targetIds: chosenIds,
        includeInterviewSlots: Boolean(current.includeInterviewSlots),
        savedClientEmail: config?.savedClientEmail || '',
        config,
      });
    }

    if (menuChoice === '1' || menuChoice === 'all' || matchesPositiveKeyword(lower, 'all')) {
      return startEmailOrSlotFlow({
        current,
        targetIds: poolIds,
        includeInterviewSlots: Boolean(current.includeInterviewSlots),
        savedClientEmail: config?.savedClientEmail || '',
        config,
      });
    }

    if (chosenIds.length > 0) {
      return startEmailOrSlotFlow({
        current,
        targetIds: chosenIds,
        includeInterviewSlots: Boolean(current.includeInterviewSlots),
        savedClientEmail: config?.savedClientEmail || '',
        config,
      });
    }

    const targetRetry = `⚠️ Please tap *All Shortlist* (${poolIds.join(', ')}), or send specific ID(s) from that list _(e.g. *${shortCandidateId(poolIds[0])}*)_.`;
    return {
      nextSession: current,
      replies: [
        makePromptReply({
          body: targetRetry,
          text: withNav(
            `⚠️ Please reply *1* for All Shortlist (${poolIds.join(', ')}), or send specific ID(s) from that list _(e.g. *${shortCandidateId(poolIds[0])}*)_.`,
          ),
          buttons: INTERVIEW_TARGET_BUTTONS,
          config,
        }),
      ],
      lead: null,
    };
  }

  // Require minimum 2 distinct interview slots
  if (current.state === 'AWAITING_INTERVIEW_SLOT') {
    if (lower === 'cancel' || lower === 'skip' || lower === 'no') {
      return {
        nextSession: emptySession(),
        replies: [{ type: 'text', text: buildClosingFooter(primaryWakeWord, config) }],
        lead: null,
      };
    }

    const slots = parseInterviewSlots(text);
    const { validSlots, pastSlots } = validateInterviewSlots(slots, {
      nowMs,
      senderPhone: config?.senderPhone || '',
    });

    if (pastSlots.length > 0) {
      const lines = [
        "⚠️ I can't accept past interview slot(s):",
        ...pastSlots.map((p) => `• *${p.slot}* — ${p.reason}`),
      ];
      if (validSlots.length > 0) {
        lines.push('', '✅ Valid future slot(s) noted:', ...validSlots.map((s) => `• ${s}`));
      }
      lines.push(
        '',
        'Please share *future interview slots* (e.g. *Tomorrow 3 PM* and *Tomorrow 5 PM*, or include a timezone like *Today 3 PM EST*).',
      );
      const pastBody = lines.join('\n');
      return {
        nextSession: current,
        replies: [
          makePromptReply({
            body: pastBody,
            text: withNav(pastBody),
            buttons: NAV_BUTTONS,
            config,
          }),
        ],
        lead: null,
      };
    }

    if (validSlots.length < 2) {
      const slotRetryBody = [
        '⚠️ Please share at least *2 preferred interview slots* so I can coordinate smoothly.',
        '',
        '*Example:*',
        '1. Tomorrow 3:00 PM IST',
        '2. Tomorrow 5:00 PM IST',
      ].join('\n');
      return {
        nextSession: current,
        replies: [
          makePromptReply({
            body: slotRetryBody,
            text: withNav(slotRetryBody),
            buttons: NAV_BUTTONS,
            config,
          }),
        ],
        lead: null,
      };
    }

    const combinedSlots = validSlots.join('\n').slice(0, 500);
    return {
      nextSession: {
        ...current,
        state: 'AWAITING_CALENDAR_INVITE',
        emailTargetIds: getEffectiveTargetIds(current),
        includeInterviewSlots: true,
        preferredInterviewSlot: combinedSlots,
        wantsCalendarInvite: null,
        navHistory: pushHistory(current, 'AWAITING_CALENDAR_INVITE'),
      },
      replies: [
        makePromptReply({
          body: buildCalendarInvitePromptBody({ includeTextOptions: false }),
          text: buildCalendarInvitePromptText(),
          buttons: CALENDAR_INVITE_BUTTONS,
          config,
        }),
      ],
      lead: null,
    };
  }

  // Calendar invite preference (Yes / No)
  if (current.state === 'AWAITING_CALENDAR_INVITE') {
    let wantsCalendarInvite = null;
    const isAmbiguous =
      /\b(?:do not know|don'?t know|not sure|maybe)\b/i.test(lower) ||
      (hasWord(lower, 'yes|yeah|yep') && hasWord(lower, 'no|nope|nah'));
    if (!isAmbiguous) {
      if (menuChoice === '1' || /^(?:y|yes|yeah|yep|sure|ok|okay|please|yes please)$/i.test(lower) || matchesPositiveKeyword(lower, 'yes|yeah|yep|sure')) {
        wantsCalendarInvite = true;
      } else if (menuChoice === '2' || /^(?:n|no|nope|nah|skip|no thanks|not needed)$/i.test(lower) || hasWord(lower, 'no|nope|nah')) {
        wantsCalendarInvite = false;
      }
    }

    if (wantsCalendarInvite === null) {
      return {
        nextSession: current,
        replies: [
          makePromptReply({
            body: '⚠️ Please tap *Yes* or *No* regarding the calendar invite.',
            text: withNav('⚠️ Please reply *1* for Yes or *2* for No regarding the calendar invite.'),
            buttons: CALENDAR_INVITE_BUTTONS,
            config,
          }),
        ],
        lead: null,
      };
    }

    return buildEmailStep({
      current,
      targetIds: getEffectiveTargetIds(current),
      includeInterviewSlots: true,
      preferredInterviewSlot: current.preferredInterviewSlot || '',
      wantsCalendarInvite,
      savedClientEmail: config?.savedClientEmail || '',
      config,
    });
  }

  // Confirm client's saved email or switch
  if (current.state === 'AWAITING_EMAIL_CONFIRM') {
    const targetIds = getEffectiveTargetIds(current);

    if (lower === '3' || lower === 'no' || lower === 'cancel' || lower === 'skip') {
      return {
        nextSession: emptySession(),
        replies: [{ type: 'text', text: buildClosingFooter(primaryWakeWord, config) }],
        lead: null,
      };
    }

    const typedNewEmail = extractEmail(clean);
    if (typedNewEmail) {
      const check = checkEmailSync(typedNewEmail);
      if (!check.ok) {
        const badBody = `⚠️ ${check.message}`;
        return {
          nextSession: current,
          replies: [
            makePromptReply({
              body: badBody,
              text: withNav(badBody),
              buttons: EMAIL_CONFIRM_BUTTONS,
              config,
            }),
          ],
          lead: null,
        };
      }
      return buildExtraEmailsStep({ current, clientEmail: check.email, targetIds, config });
    }

    if (
      lower === '1' ||
      lower === 'yes' ||
      lower === 'confirm email' ||
      lower.includes('confirm') ||
      lower.includes('same') ||
      lower.includes('saved email')
    ) {
      const saved = String(current.savedEmail || config?.savedClientEmail || '').trim().toLowerCase();
      if (saved) {
        return buildExtraEmailsStep({ current, clientEmail: saved, targetIds, config });
      }
    }

    if (
      lower === '2' ||
      lower.includes('different') ||
      lower.includes('new') ||
      lower.includes('change') ||
      lower.includes('update') ||
      lower.includes('edit')
    ) {
      const enterEmailBody = "✏️ Please type the email address you'd like me to use.";
      return {
        nextSession: {
          ...current,
          state: 'AWAITING_EMAIL',
          savedEmail: '',
          navHistory: pushHistory(current, 'AWAITING_EMAIL'),
        },
        replies: [
          makePromptReply({
            body: enterEmailBody,
            text: withNav(enterEmailBody),
            buttons: NAV_BUTTONS,
            config,
          }),
        ],
        lead: null,
      };
    }

    const saved = String(current.savedEmail || config?.savedClientEmail || '').trim().toLowerCase();
    return {
      nextSession: current,
      replies: [
        makePromptReply({
          body: buildEmailConfirmBody(targetIds, saved, current.requirement, {
            includeTextOptions: false,
          }),
          text: buildEmailConfirmText(targetIds, saved, current.requirement),
          buttons: EMAIL_CONFIRM_BUTTONS,
          config,
        }),
      ],
      lead: null,
    };
  }

  // Capture client's email -> move to extra CC emails step
  if (current.state === 'AWAITING_EMAIL') {
    if (lower === 'no' || lower === 'cancel' || lower === 'skip') {
      return {
        nextSession: emptySession(),
        replies: [{ type: 'text', text: buildClosingFooter(primaryWakeWord, config) }],
        lead: null,
      };
    }

    const email = extractEmail(clean);
    if (!email) {
      const badEmailBody = '⚠️ Please type a valid email address _(e.g. `name@domain.com`)_.';
      return {
        nextSession: current,
        replies: [
          makePromptReply({
            body: badEmailBody,
            text: withNav(badEmailBody),
            buttons: NAV_BUTTONS,
            config,
          }),
        ],
        lead: null,
      };
    }

    const emailCheck = checkEmailSync(email);
    if (!emailCheck.ok) {
      const badEmailBody = `⚠️ ${emailCheck.message}`;
      return {
        nextSession: current,
        replies: [
          makePromptReply({
            body: badEmailBody,
            text: withNav(badEmailBody),
            buttons: NAV_BUTTONS,
            config,
          }),
        ],
        lead: null,
      };
    }

    return buildExtraEmailsStep({
      current,
      clientEmail: emailCheck.email,
      targetIds: getEffectiveTargetIds(current),
      config,
    });
  }

  // Optional extra CC emails -> emit emailAction
  if (current.state === 'AWAITING_EXTRA_EMAILS') {
    const clientEmail = String(current.savedEmail || config?.savedClientEmail || '').trim().toLowerCase();
    const targetIds = getEffectiveTargetIds(current);
    const isSkip =
      lower === 'skip' ||
      lower === 'no' ||
      lower === 'no cc' ||
      lower === 'skip cc' ||
      lower === 'no cc / skip' ||
      lower === 'none' ||
      lower === 'na' ||
      lower === 'n/a' ||
      lower === 'nope' ||
      lower === 'no thanks' ||
      lower === 'nothing';

    let extraEmails = [];
    if (!isSkip) {
      const allExtracted = extractEmails(clean);
      const validSet = new Set(allExtracted);
      const rawAtTokens = (clean.match(/[^\s,;]+@[^\s,;]+/g) || []).map((t) =>
        t.replace(/^[<(]+|[>).,:;]+$/g, '').toLowerCase(),
      );
      const invalidAtTokens = rawAtTokens.filter((t) => !validSet.has(t));
      // Also flag comma-separated non-email fragments when user tried to provide a list.
      const commaParts = clean
        .split(/[,;]+/)
        .map((p) => p.trim())
        .filter(Boolean);
      const badCommaParts =
        commaParts.length > 1
          ? commaParts.filter((part) => extractEmails(part).length === 0)
          : [];
      const badTokens = [...new Set([...invalidAtTokens, ...badCommaParts])];

      if (badTokens.length > 0) {
        const badExtraBody = `⚠️ Invalid email address(es): *${badTokens.slice(0, 5).join(', ')}*.\nPlease type valid email address(es) separated by commas, or tap *Skip CC*.`;
        return {
          nextSession: current,
          replies: [
            makePromptReply({
              body: badExtraBody,
              text: withNav(
                `⚠️ Invalid email address(es): *${badTokens.slice(0, 5).join(', ')}*.\nPlease re-enter valid email address(es) separated by commas, or reply *no*.`,
              ),
              buttons: EXTRA_EMAILS_BUTTONS,
              config,
            }),
          ],
          lead: null,
        };
      }

      const parsedEmails = allExtracted.filter((e) => e !== clientEmail);
      if (parsedEmails.length === 0) {
        const onlySelf = allExtracted.length > 0 && allExtracted.every((e) => e === clientEmail);
        const dupMsgBody = onlySelf
          ? `ℹ️ *${clientEmail}* is already included. Please type any other colleagues to CC, or tap *Skip CC*.`
          : '⚠️ Please type valid email address(es) separated by commas, or tap *Skip CC*.';
        const dupMsgText = onlySelf
          ? `ℹ️ *${clientEmail}* is already included. Please type any other email address(es) to CC, or reply *no*.`
          : '⚠️ Please type valid email address(es) separated by commas, or reply *no*.';
        return {
          nextSession: current,
          replies: [
            makePromptReply({
              body: dupMsgBody,
              text: withNav(dupMsgText),
              buttons: EXTRA_EMAILS_BUTTONS,
              config,
            }),
          ],
          lead: null,
        };
      }
      extraEmails = parsedEmails;
      const blockedExtras = extraEmails
        .map((e) => checkEmailSync(e))
        .filter((res) => !res.ok);
      if (blockedExtras.length > 0) {
        const msgText = blockedExtras.map((b) => `⚠️ ${b.message}`).join('\n');
        return {
          nextSession: current,
          replies: [
            makePromptReply({
              body: `${msgText}\nPlease enter valid email address(es) separated by commas, or tap *Skip CC*.`,
              text: withNav(
                `${msgText}\nPlease enter valid email address(es) separated by commas, or reply *no*.`,
              ),
              buttons: EXTRA_EMAILS_BUTTONS,
              config,
            }),
          ],
          lead: null,
        };
      }
    }

    return {
      nextSession: {
        ...current,
        state: 'AWAITING_SPECIFIC_INSTRUCTIONS',
        emailTargetIds: targetIds,
        savedEmail: clientEmail,
        extraEmails,
        navHistory: pushHistory(current, 'AWAITING_SPECIFIC_INSTRUCTIONS'),
      },
      replies: [
        makePromptReply({
          body: buildSpecificInstructionsBody({ includeTextOptions: false }),
          text: buildSpecificInstructionsText(),
          buttons: SPECIFIC_INSTRUCTIONS_BUTTONS,
          config,
        }),
      ],
      lead: null,
    };
  }

  // Final optional step across all email requests: capture additional customer notes/instructions.
  if (current.state === 'AWAITING_SPECIFIC_INSTRUCTIONS') {
    const clientEmail = String(current.savedEmail || config?.savedClientEmail || '').trim().toLowerCase();
    const targetIds = getEffectiveTargetIds(current);
    const extraEmails = Array.isArray(current.extraEmails) ? current.extraEmails : [];
    const isSkip =
      !clean ||
      lower === 'skip' ||
      lower === 'no' ||
      lower === 'none' ||
      lower === 'none / send now' ||
      lower === 'send now' ||
      lower === 'na' ||
      lower === 'n/a' ||
      lower === 'nope' ||
      lower === 'no thanks' ||
      lower === 'nothing';

    const specificInstructions = isSkip ? '' : clean.slice(0, 1000);
    const isRequirementEmail =
      targetIds.length === 0 &&
      (!Array.isArray(current.selectedCandidateIds) || current.selectedCandidateIds.length === 0) &&
      (!Array.isArray(current.matchedCandidateIds) || current.matchedCandidateIds.length === 0) &&
      !current.includeInterviewSlots &&
      hasRequirementData(current.requirement);

    return {
      nextSession: emptySession(),
      replies: [],
      lead: null,
      emailAction: {
        kind: isRequirementEmail ? 'requirement' : 'candidate',
        to: clientEmail,
        extraEmails,
        candidateIds: targetIds,
        includeInterviewSlots: Boolean(current.includeInterviewSlots),
        preferredInterviewSlot: current.preferredInterviewSlot || '',
        wantsCalendarInvite:
          typeof current.wantsCalendarInvite === 'boolean' ? current.wantsCalendarInvite : null,
        specificInstructions,
        requirement: current.requirement,
        primaryWakeWord,
      },
    };
  }

  // Help & Support query capture
  if (current.state === 'AWAITING_SUPPORT_QUERY') {
    if (!clean) {
      const prompt = '🆘 Please type  your question so I can assist you.';
      return {
        nextSession: current,
        replies: [
          makePromptReply({
            body: prompt,
            text: withNav(prompt),
            buttons: NAV_BUTTONS,
          }),
        ],
        lead: null,
      };
    }

    return {
      nextSession: emptySession(),
      replies: [
        {
          type: 'text',
          text: `✅ Thank you — I've logged your inquiry. An *EdgeExa* representative will reach out to you shortly.\n\n${buildClosingFooter(primaryWakeWord, config)}`,
        },
      ],
      lead: {
        type: 'HELP_SUPPORT',
        requirement: emptyRequirement(),
        candidateIds: [],
        queryText: clean.slice(0, 2000),
      },
    };
  }

  return buildMenuEntry(config, activeCandidates);
}
