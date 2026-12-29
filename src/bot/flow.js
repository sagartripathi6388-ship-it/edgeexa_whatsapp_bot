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
  stripWakePhrase,
} from './parser.js';
import { matchCandidates } from './matcher.js';

export const SHORT_REPLY_DELAY_MS = 5000;
export const LONG_REPLY_DELAY_MS = 8000;
export const LONG_REPLY_THRESHOLD = 250;
const MAX_NAV_HISTORY = 6;

const NAV_FOOTER = [
  '• *back* — Previous Menu',
  '• *menu* — Main Menu',
  '• *end* — End Session',
].join('\n');

function withNav(text) {
  const clean = String(text ?? '').trim();
  return clean ? `${clean}\n\n${NAV_FOOTER}` : NAV_FOOTER;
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

export function buildMainMenuText() {
  return [
    '👋 Welcome to *EdgeExa*.',
    'I help you connect with vetted technology professionals aligned to your project goals.',
    '',
    '*How may I assist you today?*',
    '1. 🔍 *Explore Bench Profiles*',
    '2. 📞 *Speak with a Representative*',
    '3. 🆘 *Help & Support*',
    '',
    '_Please reply with *1*, *2*, or *3*._',
  ].join('\n');
}

export function buildGroupMenuText(customText = '', candidates = []) {
  const clean = typeof customText === 'string' ? customText.trim() : '';
  if (clean) return clean;
  const platformLabel = formatPlatformLabel(candidates);
  const optionOneLabel = platformLabel
    ? `Available ${platformLabel} Professionals`
    : 'Available Professionals';
  return [
    '👋 Welcome to *EdgeExa*. How may I assist you today?',
    '',
    `1. 📋 *${optionOneLabel}* _(bench snapshot)_`,
    '2. 🎯 *Specific Requirement* _(filter by modules, experience, or role)_',
    '',
    '_Please reply with *1* or *2*._',
  ].join('\n');
}

function buildClosingFooter(primaryWakeWord = 'edgeexa', config = {}) {
  if (config?.isGroupSession) {
    return '🙏 _Thank you for connecting with *EdgeExa*. Tag me in this group anytime to reconnect._';
  }
  return `🙏 _Thank you for connecting with *EdgeExa*. Send *${primaryWakeWord}* (or tag me in a group) anytime to reconnect._`;
}

function buildRequirementPromptText() {
  return withNav(
    [
      '🎯 Please share your *requirement details* (Platform, Modules, Experience & Role):',
      '',
      '*Example:*',
      'Platform: ServiceNow',
      'Modules: ITSM, IRM',
      'Experience: 5–7 years',
      'Role: Specialist',
      '',
      '_Or send it in a single line, e.g. `ServiceNow ITSM 5+ years` or `Ivanti 5+ yrs`._',
    ].join('\n'),
  );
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

function emptySession() {
  return {
    state: 'NEW',
    requirement: emptyRequirement(),
    matchedCandidateIds: [],
    selectedCandidateIds: [],
    emailTargetIds: [],
    includeInterviewSlots: false,
    preferredInterviewSlot: '',
    wantsCalendarInvite: null,
    extraEmails: [],
    savedEmail: '',
    navHistory: [],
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
  if (config?.isGroupSession) {
    return {
      nextSession: { ...emptySession(), state: 'GROUP_MENU' },
      replies: [{ type: 'text', text: buildGroupMenuText(config.groupMenuMessage, candidates) }],
      lead: null,
    };
  }
  return {
    nextSession: { ...emptySession(), state: 'MAIN_MENU' },
    replies: [{ type: 'text', text: buildMainMenuText() }],
    lead: null,
  };
}

function buildPostCvOptionsText(selectedIds, matchedIds) {
  const viewedLabel = selectedIds.join(', ');
  const lines = [
    `*How would you like to proceed?* _(Selected: ${viewedLabel})_`,
    '1. 📅 *Schedule an Interview*',
    '2. ✉️ *Email Full CV & Details Only*',
  ];
  if (matchedIds.length > 0) {
    lines.push('3. 🔁 *Explore More / Back to Snapshot*');
  }
  lines.push('', '_Tip: Reply directly with another Profile ID (e.g. *102*) to add it to your shortlist._');
  return withNav(lines.join('\n'));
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

function buildNoMatchText(requirement) {
  return withNav(
    [
      `⚠️ I am unable to find a match for *${formatRequirementSummary(requirement)}* in my current database.`,
      '',
      '*Next steps:*',
      '1. 🔎 *Refine your search criteria*',
      '2. ✉️ *Send requirement over email* _(revert within *2 hours*)_',
    ].join('\n'),
  );
}

function buildInterviewTargetText(selectedIds, includeInterviewSlots) {
  const prompt = includeInterviewSlots
    ? '📅 Which shortlisted profile(s) would you like to schedule an interview for?'
    : '✉️ Which shortlisted profile(s) should I include in the email?';
  return withNav(
    [
      prompt,
      `1. *All shortlisted* (${selectedIds.join(', ')})`,
      `2. *Specific ID(s)* — e.g. *${shortCandidateId(selectedIds[0])}*`,
    ].join('\n'),
  );
}

function buildInterviewSlotPromptText(targetIds) {
  return withNav(
    [
      `📅 I'm coordinating an interview for *${targetIds.join(', ')}*.`,
      'Please share at least *2 preferred interview slots* (date & time):',
      '',
      '*Example:*',
      '1. Tomorrow, 3:00 PM IST',
      '2. 26 Dec, 11:00 AM – 1:00 PM IST',
    ].join('\n'),
  );
}

function buildCalendarInvitePromptText() {
  return withNav(
    [
      '🗓️ Would you like a *Calendar Invite* sent for this interview?',
      '1. ✅ Yes',
      '2. ❌ No',
    ].join('\n'),
  );
}

function buildEmailConfirmText(targetIds, cleanSaved, requirement = null) {
  if (targetIds.length === 0) {
    return withNav(
      [
        `✉️ Shall I send your requirement (*${formatRequirementSummary(requirement)}*) over email to your registered address *${cleanSaved}*? _(Our team will revert within *2 hours*.)_`,
        `1. ✅ Yes, send to *${cleanSaved}*`,
        '2. ✏️ Use a different email address',
      ].join('\n'),
    );
  }
  return withNav(
    [
      `✉️ Shall I send the *full CV${targetIds.length > 1 ? 's' : ''} and profile details* for *${targetIds.join(', ')}* to your registered email *${cleanSaved}*?`,
      `1. ✅ Yes, send to *${cleanSaved}*`,
      '2. ✏️ Use a different email address',
    ].join('\n'),
  );
}

function buildEmailPromptText(
  targetIds,
  includeInterviewSlots,
  preferredInterviewSlot,
  requirement = null,
) {
  if (targetIds.length === 0) {
    return withNav(
      `✉️ Please share your *business email address* so I can send your requirement (*${formatRequirementSummary(requirement)}*) over email. Our team will revert within *2 hours*.`,
    );
  }
  if (includeInterviewSlots) {
    const slotPreview = String(preferredInterviewSlot || '').replace(/\n+/g, ' | ');
    return withNav(
      `✅ Noted (*${slotPreview}*). Please share your *business email address* so I can send the full CV${targetIds.length > 1 ? 's' : ''}, profile details, and your requested slots.`,
    );
  }
  return withNav(
    `✉️ Please share your *business email address* so I can send the full CV${targetIds.length > 1 ? 's' : ''} and profile details for *${targetIds.join(', ')}*.`,
  );
}

function buildExtraEmailsPromptText(clientEmail) {
  return withNav(
    [
      `➕ Apart from your email (*${clientEmail}*), would you like to add any other email address(es) in CC?`,
      '• Type email(s) separated by commas',
      '• Or reply *no*',
    ].join('\n'),
  );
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

function buildSnapshotCaption(matchedList, { requirement = null } = {}) {
  const platformLabel = formatPlatformLabel(matchedList) || 'tech';
  const count = matchedList.length;
  const header = `📸 Here is the current bench snapshot of available *${platformLabel}* professional${count === 1 ? '' : 's'}.`;
  const hasFilter =
    requirement &&
    (requirement.platform ||
      requirement.modules?.length > 0 ||
      requirement.experienceMin !== null ||
      requirement.role);
  const filterLine = hasFilter ? `🔎 Filter: *${formatRequirementSummary(requirement)}*` : '';
  const firstId = shortCandidateId(matchedList[0]?.candidateId || 'EMP-101');
  const secondId = matchedList[1]?.candidateId ? shortCandidateId(matchedList[1].candidateId) : '';
  const exampleHint = secondId
    ? `e.g. *${firstId}* or *${firstId}, ${secondId}*`
    : `e.g. *${firstId}*`;

  const body = [
    header,
    filterLine,
    '',
    `Reply with the Profile ID(s) (${exampleHint}) to receive detailed *Profile Snapshots*.`,
    '• Reply *all*',
    '• Reply *2* to refine with Specific Requirement',
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n');

  return withNav(body);
}

/**
 * Re-renders the exact prompt/content for a session state.
 * Shared by both "back" (Previous Menu, includeImages: true) and "extend" (includeImages: false).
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
    return [{ type: 'text', text: buildGroupMenuText(config?.groupMenuMessage, activeCandidates) }];
  }
  if (state === 'MAIN_MENU') {
    return [{ type: 'text', text: buildMainMenuText() }];
  }
  if (state === 'AWAITING_REQUIREMENT') {
    return [{ type: 'text', text: buildRequirementPromptText() }];
  }
  if (state === 'AWAITING_NO_MATCH_ACTION') {
    return [{ type: 'text', text: buildNoMatchText(session.requirement) }];
  }
  if (state === 'AWAITING_NEXT_ACTION') {
    const matchedIds = Array.isArray(session.matchedCandidateIds) ? session.matchedCandidateIds : [];
    const listToShow = matchedIds.map((id) => candidateMap.get(String(id).toUpperCase())).filter(Boolean);
    const effectiveList = listToShow.length > 0 ? listToShow : activeCandidates;
    const platformLabel = formatPlatformLabel(effectiveList) || 'Tech';
    const heading = `Available ${platformLabel} Professionals`;
    const textReply = {
      type: 'text',
      text: buildSnapshotCaption(effectiveList, { requirement: session.requirement }),
    };
    if (includeImages && effectiveList.length > 0) {
      return [
        {
          type: 'full_list_image',
          heading,
          candidateIds: effectiveList.map((c) => c.candidateId),
        },
        textReply,
      ];
    }
    return [textReply];
  }
  if (state === 'AWAITING_INTERVIEW_PROMPT') {
    const selectedIds =
      Array.isArray(session.selectedCandidateIds) && session.selectedCandidateIds.length > 0
        ? session.selectedCandidateIds
        : session.matchedCandidateIds || [];
    const matchedIds = Array.isArray(session.matchedCandidateIds) ? session.matchedCandidateIds : [];
    return [{ type: 'text', text: buildPostCvOptionsText(selectedIds, matchedIds) }];
  }
  if (state === 'AWAITING_INTERVIEW_TARGET') {
    const selectedIds =
      Array.isArray(session.selectedCandidateIds) && session.selectedCandidateIds.length > 0
        ? session.selectedCandidateIds
        : session.matchedCandidateIds || [];
    return [{ type: 'text', text: buildInterviewTargetText(selectedIds, Boolean(session.includeInterviewSlots)) }];
  }
  if (state === 'AWAITING_INTERVIEW_SLOT') {
    return [{ type: 'text', text: buildInterviewSlotPromptText(getEffectiveTargetIds(session)) }];
  }
  if (state === 'AWAITING_CALENDAR_INVITE') {
    return [{ type: 'text', text: buildCalendarInvitePromptText() }];
  }
  if (state === 'AWAITING_EMAIL_CONFIRM') {
    const saved = String(session.savedEmail || config?.savedClientEmail || '').trim().toLowerCase();
    return [
      {
        type: 'text',
        text: buildEmailConfirmText(getEffectiveTargetIds(session), saved, session.requirement),
      },
    ];
  }
  if (state === 'AWAITING_EMAIL') {
    return [
      {
        type: 'text',
        text: buildEmailPromptText(
          getEffectiveTargetIds(session),
          Boolean(session.includeInterviewSlots),
          session.preferredInterviewSlot,
          session.requirement,
        ),
      },
    ];
  }
  if (state === 'AWAITING_EXTRA_EMAILS') {
    const saved = String(session.savedEmail || config?.savedClientEmail || '').trim().toLowerCase();
    return [{ type: 'text', text: buildExtraEmailsPromptText(saved) }];
  }
  if (state === 'AWAITING_SUPPORT_QUERY') {
    return [
      {
        type: 'text',
        text: withNav('🆘 Please share your question below, and I\'ll pass it straight to our team.'),
      },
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

  for (const id of selectedIds.slice(0, maxProfiles)) {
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
      return {
        found: false,
        replies: [
          {
            type: 'text',
            text: withNav(`⚠️ I couldn't find an active profile for *${notFoundIds.join(', ')}*.\n\n${validHint}`),
          },
        ],
        lead: null,
      };
    }

    const hint = config?.isGroupSession
      ? '_Tag me in this group to explore available profiles._'
      : `_Send *${primaryWakeWord}* (or tag me in a group) to explore available profiles._`;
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

  const closingParts = [];
  if (sentImageIds.length > 0) {
    closingParts.push(
      `✅ Profile Snapshot${sentImageIds.length > 1 ? 's' : ''} shared for *${sentImageIds.join(', ')}*.`,
    );
  }
  if (notFoundIds.length > 0) {
    closingParts.push(`⚠️ No active profile found for: ${notFoundIds.join(', ')}`);
  }
  closingParts.push('', buildPostCvOptionsText(combinedSelected, keptMatched));

  replies.push({ type: 'text', text: closingParts.join('\n') });

  return {
    found: true,
    nextSession: {
      ...emptySession(),
      state: 'AWAITING_INTERVIEW_PROMPT',
      requirement: requirement || emptyRequirement(),
      matchedCandidateIds: keptMatched,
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

function buildSnapshotResponse({ matchedCandidates, requirement = null, navHistory = [] }) {
  const matchedIds = matchedCandidates.map((c) => c.candidateId);
  const platformLabel = formatPlatformLabel(matchedCandidates) || 'Tech';
  const heading = `Available ${platformLabel} Professionals`;

  return {
    nextSession: {
      ...emptySession(),
      state: 'AWAITING_NEXT_ACTION',
      requirement: requirement || emptyRequirement(),
      matchedCandidateIds: matchedIds,
      selectedCandidateIds: [],
      navHistory,
    },
    replies: [
      {
        type: 'full_list_image',
        heading,
        candidateIds: matchedIds,
      },
      {
        type: 'text',
        text: buildSnapshotCaption(matchedCandidates, { requirement }),
      },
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
        navHistory,
      },
      replies: [{ type: 'text', text: buildNoMatchText(parsedReq) }],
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
  });
}

function buildEmailStep({
  current,
  targetIds,
  includeInterviewSlots,
  preferredInterviewSlot = '',
  wantsCalendarInvite = null,
  savedClientEmail = '',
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
      replies: [{ type: 'text', text: buildEmailConfirmText(targetIds, cleanSaved, current.requirement) }],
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
      {
        type: 'text',
        text: buildEmailPromptText(
          targetIds,
          includeInterviewSlots,
          preferredInterviewSlot,
          current.requirement,
        ),
      },
    ],
    lead: null,
  };
}

function buildExtraEmailsStep({ current, clientEmail, targetIds }) {
  return {
    nextSession: {
      ...current,
      state: 'AWAITING_EXTRA_EMAILS',
      emailTargetIds: targetIds,
      savedEmail: clientEmail,
      extraEmails: [],
      navHistory: pushHistory(current, 'AWAITING_EXTRA_EMAILS'),
    },
    replies: [{ type: 'text', text: buildExtraEmailsPromptText(clientEmail) }],
    lead: null,
  };
}

function startEmailOrSlotFlow({ current, targetIds, includeInterviewSlots, savedClientEmail = '' }) {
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
      replies: [{ type: 'text', text: buildInterviewSlotPromptText(targetIds) }],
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
  });
}

/**
 * Pure state-machine transition handler implementing the EdgeExa WhatsApp flowchart
 * with tag-only group triggering, navHistory exact Previous Menu restoration,
 * clear session extend confirmations, 2+ interview slot capture, calendar invite prompt,
 * and extra CC email collection.
 */
export function handleBotMessage({ session, text, candidates, config }) {
  const current = session?.state ? session : emptySession();
  const clean = normalizeText(text);
  const lower = clean.toLowerCase();
  const menuChoice = lower.replace(/[.)]+$/, '').trim();
  const wakeWords =
    Array.isArray(config?.wakeWords) && config.wakeWords.length > 0
      ? config.wakeWords
      : ['edgeexa', 'edgexa'];
  const primaryWakeWord = wakeWords[0] || 'edgeexa';
  const knownModules = collectKnownModules(candidates);
  const hasWakeWord = matchesWakeWord(clean, wakeWords);
  const activeCandidates = (Array.isArray(candidates) ? candidates : []).filter(
    (c) => c && c.active !== false,
  );

  // When no session is active, silently ignore un-triggered messages.
  if (current.state === 'NEW' && !config?.groupTriggered && !hasWakeWord) {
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
      Boolean(current.warnedAt) && current.state !== 'AWAITING_SUPPORT_QUERY';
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
      const currentPromptReplies = renderStateReplies(current, activeCandidates, config, {
        includeImages: false,
      });
      const promptText = currentPromptReplies
        .filter((r) => r.type === 'text' && r.text)
        .map((r) => r.text)
        .join('\n\n');
      const confirmHeader = `✅ *Session extended by ${extendCmd.minutes} minutes.* Picking up right where we left off:`;
      return {
        nextSession: current,
        extendSessionMinutes: extendCmd.minutes,
        replies: [
          {
            type: 'text',
            text: promptText ? `${confirmHeader}\n\n${promptText}` : confirmHeader,
          },
        ],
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

  // Active group session + bare @bot mention (no extra text): gently re-show current step.
  if (current.state !== 'NEW' && config?.isGroupSession && config?.groupTriggered && !clean) {
    const currentPromptReplies = renderStateReplies(current, activeCandidates, config, {
      includeImages: false,
    });
    const promptText = currentPromptReplies
      .filter((r) => r.type === 'text' && r.text)
      .map((r) => r.text)
      .join('\n\n');
    const header = "👋 I'm right here! Continuing where we left off:";
    return {
      nextSession: current,
      replies: [{ type: 'text', text: promptText ? `${header}\n\n${promptText}` : header }],
      lead: null,
    };
  }

  // Entry / wake-up handler (groups only set groupTriggered when explicitly @mentioned).
  if (
    current.state === 'NEW' ||
    (!config?.isGroupSession &&
      hasWakeWord &&
      current.state !== 'AWAITING_SUPPORT_QUERY' &&
      current.state !== 'AWAITING_INTERVIEW_SLOT' &&
      current.state !== 'AWAITING_CALENDAR_INVITE' &&
      current.state !== 'AWAITING_EMAIL_CONFIRM' &&
      current.state !== 'AWAITING_EMAIL' &&
      current.state !== 'AWAITING_EXTRA_EMAILS')
  ) {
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
      /^(?:all|full(?:\s+list)?|list|snapshot|snapshots|available(?:\s+profiles?|\s+list|\s+professionals?)?|bench(?:\s+snapshot|\s+list)?)$/i.test(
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
      });
    }

    if (
      menuChoice === '2' ||
      /^(?:specific(?:\s+requirement|\s+need|\s+profile)?|requirement|need|search|filter|explore)$/i.test(
        lower,
      )
    ) {
      return {
        nextSession: {
          ...emptySession(),
          state: 'AWAITING_REQUIREMENT',
          navHistory: pushHistory(current, 'AWAITING_REQUIREMENT'),
        },
        replies: [{ type: 'text', text: buildRequirementPromptText() }],
        lead: null,
      };
    }

    if (extractCandidateIds(clean, { allowBareNumbers: true }).length > 0) {
      return {
        nextSession: current,
        replies: [
          {
            type: 'text',
            text: [
              '⚠️ Please choose option *1* or *2* first before entering a Profile ID.',
              '',
              buildGroupMenuText(config.groupMenuMessage, activeCandidates),
            ].join('\n'),
          },
        ],
        lead: null,
      };
    }

    return {
      nextSession: current,
      replies: [{ type: 'text', text: buildGroupMenuText(config.groupMenuMessage, activeCandidates) }],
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
        replies: [{ type: 'text', text: buildRequirementPromptText() }],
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
      return {
        nextSession: {
          ...emptySession(),
          state: 'AWAITING_SUPPORT_QUERY',
          navHistory: pushHistory(current, 'AWAITING_SUPPORT_QUERY'),
        },
        replies: [
          {
            type: 'text',
            text: withNav('🆘 Please share your question below, and I\'ll pass it straight to our team.'),
          },
        ],
        lead: null,
      };
    }

    const isIdOnlyAttempt = extractCandidateIds(clean, { allowBareNumbers: true }).length > 0;
    return {
      nextSession: current,
      replies: [
        {
          type: 'text',
          text: [
            isIdOnlyAttempt
              ? '⚠️ Profile IDs can only be requested after viewing matching profiles. Please choose an option below:'
              : '⚠️ I didn\'t catch that option. Please reply with:',
            '1. 🔍 *Explore Bench Profiles*',
            '2. 📞 *Speak with a Representative*',
            '3. 🆘 *Help & Support*',
          ].join('\n'),
        },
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
        ? '⚠️ Profile IDs can only be selected after viewing the bench snapshot or search results. Please share your requirement below, or reply *menu* and choose *1* for Available Professionals.'
        : '⚠️ Profile IDs can only be selected after viewing matching profiles. Please share your requirement below first.';
      return {
        nextSession: current,
        replies: [
          {
            type: 'text',
            text: [idHint, '', buildRequirementPromptText()].join('\n'),
          },
        ],
        lead: null,
      };
    }

    const parsedReq = parseRequirementInput(text, { knownModules });
    if (!parsedReq) {
      return {
        nextSession: current,
        replies: [
          {
            type: 'text',
            text: [
              '⚠️ I couldn\'t identify the requirement details. Please include a platform, module, experience, or role.',
              '',
              buildRequirementPromptText(),
            ].join('\n'),
          },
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
    if (menuChoice === '1' || matchesPositiveKeyword(lower, 'search|try|refine')) {
      return {
        nextSession: {
          ...emptySession(),
          state: 'AWAITING_REQUIREMENT',
          navHistory: pushHistory(current, 'AWAITING_REQUIREMENT'),
        },
        replies: [{ type: 'text', text: buildRequirementPromptText() }],
        lead: null,
      };
    }
    if (menuChoice === '2' || matchesPositiveKeyword(lower, 'email|send|assist|assistance')) {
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
      });
    }
    return {
      nextSession: current,
      replies: [
        {
          type: 'text',
          text: withNav(
            'Please reply with *1* to refine your search or *2* to send this requirement over email _(revert within *2 hours*)_.',
          ),
        },
      ],
      lead: null,
    };
  }

  // After snapshot PNG
  if (current.state === 'AWAITING_NEXT_ACTION') {
    if (
      menuChoice === '2' ||
      /^(?:specific(?:\s+requirement|\s+need)?|requirement|need|refine|search|filter)$/i.test(lower)
    ) {
      return {
        nextSession: {
          ...emptySession(),
          state: 'AWAITING_REQUIREMENT',
          navHistory: pushHistory(current, 'AWAITING_REQUIREMENT'),
        },
        replies: [{ type: 'text', text: buildRequirementPromptText() }],
        lead: null,
      };
    }

    if (
      menuChoice === '1' ||
      /^(?:all|send\s+all|show\s+all|get\s+all|request\s+cv|all\s+cv|all\s+profiles?|all\s+snapshots?|cv)$/i.test(
        lower,
      )
    ) {
      const allowedIds = (current.matchedCandidateIds || []).map((id) => id.toUpperCase());
      if (allowedIds.length === 0) {
        return {
          nextSession: {
            ...emptySession(),
            state: 'AWAITING_REQUIREMENT',
            navHistory: pushHistory(current, 'AWAITING_REQUIREMENT'),
          },
          replies: [{ type: 'text', text: buildRequirementPromptText() }],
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
        navHistory: pushHistory(current, 'AWAITING_INTERVIEW_PROMPT'),
        maxProfiles: config.maxProfilesPerSearch || 10,
        primaryWakeWord,
        config,
        inActiveSession: true,
      });
      if (!result.found) {
        return { nextSession: current, replies: result.replies, lead: null };
      }
      return { nextSession: result.nextSession, replies: result.replies, lead: result.lead };
    }

    const firstId = shortCandidateId((current.matchedCandidateIds || [])[0] || 'EMP-101');
    return {
      nextSession: current,
      replies: [
        {
          type: 'text',
          text: withNav(
            [
              `Please reply with Profile ID(s) _(e.g. *${firstId}*)_ to view Profile Snapshot(s).`,
              '• *1* or *all* — receive every Profile Snapshot shown',
              '• *2* — refine with Specific Requirement',
            ].join('\n'),
          ),
        },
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
          replies: [{ type: 'text', text: buildInterviewTargetText(selectedIds, true) }],
          lead: null,
        };
      }
      return startEmailOrSlotFlow({
        current,
        targetIds: selectedIds,
        includeInterviewSlots: true,
        savedClientEmail: config?.savedClientEmail || '',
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
          replies: [{ type: 'text', text: buildInterviewTargetText(selectedIds, false) }],
          lead: null,
        };
      }
      return startEmailOrSlotFlow({
        current,
        targetIds: selectedIds,
        includeInterviewSlots: false,
        savedClientEmail: config?.savedClientEmail || '',
      });
    }

    if (
      matchedIds.length > 0 &&
      (menuChoice === '3' || matchesPositiveKeyword(lower, 'another|list|explore'))
    ) {
      const candidateMap = new Map(activeCandidates.map((c) => [c.candidateId.toUpperCase(), c]));
      const listToShow = matchedIds.map((id) => candidateMap.get(id.toUpperCase())).filter(Boolean);
      const platformLabel = formatPlatformLabel(listToShow) || 'Tech';
      const heading = `Available ${platformLabel} Professionals`;
      return {
        nextSession: {
          ...current,
          state: 'AWAITING_NEXT_ACTION',
          navHistory: pushHistory(current, 'AWAITING_NEXT_ACTION'),
        },
        replies: [
          {
            type: 'full_list_image',
            heading,
            candidateIds: listToShow.map((c) => c.candidateId),
          },
          {
            type: 'text',
            text: withNav(
              [
                `🔁 Here is the bench snapshot again. _(Shortlisted: ${selectedIds.join(', ')})_`,
                'Reply with another Profile ID _(e.g. *102*)_ to review, or *all*.',
              ].join('\n'),
            ),
          },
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
      replies: [{ type: 'text', text: buildPostCvOptionsText(selectedIds, matchedIds) }],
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
      });
    }

    if (menuChoice === '1' || menuChoice === 'all' || matchesPositiveKeyword(lower, 'all')) {
      return startEmailOrSlotFlow({
        current,
        targetIds: poolIds,
        includeInterviewSlots: Boolean(current.includeInterviewSlots),
        savedClientEmail: config?.savedClientEmail || '',
      });
    }

    if (chosenIds.length > 0) {
      return startEmailOrSlotFlow({
        current,
        targetIds: chosenIds,
        includeInterviewSlots: Boolean(current.includeInterviewSlots),
        savedClientEmail: config?.savedClientEmail || '',
      });
    }

    return {
      nextSession: current,
      replies: [
        {
          type: 'text',
          text: withNav(
            `⚠️ Please reply *1* for all shortlisted (${poolIds.join(', ')}), or send specific ID(s) from that list _(e.g. *${shortCandidateId(poolIds[0])}*)_.`,
          ),
        },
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
    if (slots.length < 2) {
      return {
        nextSession: current,
        replies: [
          {
            type: 'text',
            text: withNav(
              [
                '⚠️ Please share at least *2 preferred interview slots* so we can coordinate smoothly.',
                '',
                '*Example:*',
                '1. Tomorrow, 3:00 PM IST',
                '2. 26 Dec, 11:00 AM – 1:00 PM IST',
              ].join('\n'),
            ),
          },
        ],
        lead: null,
      };
    }

    const combinedSlots = slots.join('\n').slice(0, 500);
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
      replies: [{ type: 'text', text: buildCalendarInvitePromptText() }],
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
          {
            type: 'text',
            text: withNav('⚠️ Please reply *1* for Yes or *2* for No regarding the calendar invite.'),
          },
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
      return buildExtraEmailsStep({ current, clientEmail: typedNewEmail, targetIds });
    }

    if (
      lower === '1' ||
      lower === 'yes' ||
      lower.includes('confirm') ||
      lower.includes('same')
    ) {
      const saved = String(current.savedEmail || config?.savedClientEmail || '').trim().toLowerCase();
      if (saved) {
        return buildExtraEmailsStep({ current, clientEmail: saved, targetIds });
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
      return {
        nextSession: {
          ...current,
          state: 'AWAITING_EMAIL',
          savedEmail: '',
          navHistory: pushHistory(current, 'AWAITING_EMAIL'),
        },
        replies: [
          {
            type: 'text',
            text: withNav('✏️ Please enter the email address you\'d like me to use.'),
          },
        ],
        lead: null,
      };
    }

    const saved = String(current.savedEmail || config?.savedClientEmail || '').trim().toLowerCase();
    return {
      nextSession: current,
      replies: [{ type: 'text', text: buildEmailConfirmText(targetIds, saved, current.requirement) }],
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
      return {
        nextSession: current,
        replies: [
          {
            type: 'text',
            text: withNav('⚠️ Please enter a valid email address _(e.g. `name@company.com`)_.'),
          },
        ],
        lead: null,
      };
    }

    return buildExtraEmailsStep({
      current,
      clientEmail: email,
      targetIds: getEffectiveTargetIds(current),
    });
  }

  // Optional extra CC emails -> emit emailAction
  if (current.state === 'AWAITING_EXTRA_EMAILS') {
    const clientEmail = String(current.savedEmail || config?.savedClientEmail || '').trim().toLowerCase();
    const targetIds = getEffectiveTargetIds(current);
    const isSkip =
      lower === 'skip' ||
      lower === 'no' ||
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
        return {
          nextSession: current,
          replies: [
            {
              type: 'text',
              text: withNav(
                `⚠️ Invalid email address(es): *${badTokens.slice(0, 5).join(', ')}*.\nPlease re-enter valid email address(es) separated by commas, or reply *no*.`,
              ),
            },
          ],
          lead: null,
        };
      }

      const parsedEmails = allExtracted.filter((e) => e !== clientEmail);
      if (parsedEmails.length === 0) {
        const onlySelf = allExtracted.length > 0 && allExtracted.every((e) => e === clientEmail);
        return {
          nextSession: current,
          replies: [
            {
              type: 'text',
              text: withNav(
                onlySelf
                  ? `ℹ️ *${clientEmail}* is already included. Please enter any other email address(es) to CC, or reply *no*.`
                  : '⚠️ Please enter valid email address(es) separated by commas, or reply *no*.',
              ),
            },
          ],
          lead: null,
        };
      }
      extraEmails = parsedEmails;
    }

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
        requirement: current.requirement,
        primaryWakeWord,
      },
    };
  }

  // Help & Support query capture
  if (current.state === 'AWAITING_SUPPORT_QUERY') {
    if (!clean) {
      return {
        nextSession: current,
        replies: [{ type: 'text', text: withNav('🆘 Please type your question so I can assist you.') }],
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
