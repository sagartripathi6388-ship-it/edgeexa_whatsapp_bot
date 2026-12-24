import {
  extractCandidateIds,
  extractEmail,
  isGreetingOrReset,
  matchesWakeWord,
  normalizeText,
  parseExtendCommand,
  parseRequirementInput,
  stripWakePhrase,
} from './parser.js';
import { matchCandidates } from './matcher.js';

export const SHORT_REPLY_DELAY_MS = 5000;
export const LONG_REPLY_DELAY_MS = 10000;
export const LONG_REPLY_THRESHOLD = 250;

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
 * Returns the typing/send delay in ms: 5s for short replies, 10s for long text or image replies.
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
  if (reply.type === 'image' || reply.type === 'full_list_image') return longMs;
  const textLen = typeof reply.text === 'string' ? reply.text.trim().length : 0;
  return textLen >= threshold ? longMs : shortMs;
}

export function isSafeHttpsUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return false;
  }
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return false;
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
    '👋 Welcome to *EdgeExa*! We help you connect with vetted tech consultants quickly.',
    '',
    '*How can we help you?*',
    '1. 🔍 Explore Profiles',
    '2. 📞 Contact Us',
    '3. 🆘 Help & Support',
    '',
    '_Reply with 1, 2, or 3._',
  ].join('\n');
}

export function buildGroupMenuText(customText = '', candidates = []) {
  const clean = typeof customText === 'string' ? customText.trim() : '';
  if (clean) return clean;
  const platformLabel = formatPlatformLabel(candidates);
  const optionOneLabel = platformLabel
    ? `Available ${platformLabel} Professionals`
    : 'Available Professionals (Snapshots)';
  return [
    '👋 Welcome to *EdgeExa*! How can we help you?',
    '',
    `1. 📋 *${optionOneLabel}* _(bench snapshot image)_`,
    '2. 🎯 *Specific Need* _(filter by platform, modules, experience, or ID)_',
    '',
    '_Reply with 1 or 2._',
  ].join('\n');
}

function buildClosingFooter(primaryWakeWord = 'edgeexa') {
  return `🙏 _Thank you for connecting with EdgeExa! Send *${primaryWakeWord}* (or tag me in a group) anytime to start again._`;
}

function buildRequirementPromptText() {
  return [
    '🎯 Please share your *Specific Need* (Platform, Modules, Experience & Role):',
    '',
    'Example:',
    'Platform: ServiceNow',
    'Modules: ITSM, IRM',
    'Experience: 5-7 years',
    'Role: Specialist',
    '',
    '_Or type it in one line, e.g. `ServiceNow ITSM 5+ years` or `Ivanti 5+ yrs`._',
    '_Reply *0* to go back to the menu._',
  ].join('\n');
}

function buildContactUsText(rep, primaryWakeWord) {
  const header = rep.role ? `*${rep.name}* (${rep.role})` : `*${rep.name}*`;
  const lines = [
    '📞 You can reach our representative directly:',
    '',
    header,
    `📱 Phone / WhatsApp: ${rep.phone}`,
  ];
  if (rep.email) lines.push(`✉️ Email: ${rep.email}`);
  if (rep.hours) lines.push(`🕒 Hours: ${rep.hours}`);
  lines.push('', buildClosingFooter(primaryWakeWord));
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

function formatCandidateCard(result, { showName = false } = {}) {
  const { candidate, matchType, matchedCertTerms } = result;
  const headerName = showName ? ` — ${candidate.name}` : '';
  const lines = [
    `👤 *${candidate.candidateId}${headerName}*`,
    `• Platform: ${candidate.platform || 'ServiceNow'} | Specialty: ${candidate.title || candidate.roleLabel || 'Specialist'}`,
    `• Modules: ${(candidate.modules || []).join(', ') || 'N/A'}`,
    `• Experience: ${candidate.serviceNowExperience || `${candidate.experienceYearsMin}+ Years`} | Availability: ${candidate.availability || 'On request'}`,
    `• Location: ${candidate.location || 'Remote'} | Shift: ${candidate.workShift || 'Flexible'}`,
  ];

  if (candidate.certifications?.length) {
    lines.push(`• Certifications: ${candidate.certifications.join(', ')}`);
  }
  if (matchType === 'RELATED_CERT' && matchedCertTerms?.length) {
    lines.push(`• Note: _Matched via related certification (${matchedCertTerms.join(', ').toUpperCase()})_`);
  } else if (matchType === 'PARTIAL') {
    lines.push('• Note: _Partial module match_');
  }
  if (candidate.summary) {
    lines.push(`• Summary: ${candidate.summary}`);
  }
  return lines.join('\n');
}

function emptySession() {
  return {
    state: 'NEW',
    requirement: {
      raw: '',
      platform: '',
      modules: [],
      experienceMin: null,
      experienceMax: null,
      role: '',
    },
    matchedCandidateIds: [],
    selectedCandidateIds: [],
    emailTargetIds: [],
    includeInterviewSlots: false,
    preferredInterviewSlot: '',
    savedEmail: '',
  };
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
    `*What would you like to do next?* _(Selected: ${viewedLabel})_`,
    '1. 📅 Schedule Interview',
    '2. ✉️ Email CV & Details Only',
  ];
  if (matchedIds.length > 0) {
    lines.push('3. 🔁 Select Another / Back to List');
    lines.push('4. ✅ Close');
  } else {
    lines.push('3. ✅ Close');
  }
  lines.push('', `_Or reply directly with another Employee ID (e.g. *EMP-102*) to view it too._`);
  return lines.join('\n');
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
  // WhatsApp image captions have a 1024-character hard limit.
  return caption.length > 1000 ? `${caption.slice(0, 997)}...` : caption;
}

function buildSnapshotCaption(matchedList, { requirement = null, groupName = '' } = {}) {
  const platformLabel = formatPlatformLabel(matchedList) || 'tech';
  const count = matchedList.length;
  const header = `📸 View snapshots of available *${platformLabel}* professional${count === 1 ? '' : 's'} on bench${groupName ? ` (${groupName})` : ''}.`;
  const filterLine = requirement ? `🔎 Filter: *${formatRequirementSummary(requirement)}*` : '';
  const firstId = matchedList[0]?.candidateId || 'EMP-101';
  const secondId = matchedList[1]?.candidateId;
  const exampleHint = secondId
    ? `e.g. *${firstId}* or *${firstId}, ${secondId}*`
    : `e.g. *${firstId}*`;

  return [
    header,
    filterLine,
    '',
    `Reply with Employee ID(s) (${exampleHint}) to get CV(s) & full details.`,
    '• Reply *all* to receive all CVs above',
    '• Reply *2* to refine with Specific Need',
    '• Reply *0* for Menu',
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n');
}

function buildCvDeliveryResult({
  selectedIds,
  candidates,
  requirement,
  existingMatchedIds = [],
  existingSelectedIds = [],
  maxProfiles = 5,
  primaryWakeWord = 'edgeexa',
}) {
  const candidateMap = new Map(
    (Array.isArray(candidates) ? candidates : []).map((c) => [
      String(c.candidateId).toUpperCase(),
      c,
    ]),
  );

  const replies = [];
  const missingImageIds = [];
  const sentImageIds = [];
  const notFoundIds = [];

  for (const id of selectedIds.slice(0, maxProfiles)) {
    const candidate = candidateMap.get(id);
    if (!candidate || candidate.active === false) {
      notFoundIds.push(id);
      continue;
    }

    if (isSafeHttpsUrl(candidate.cvImageUrl)) {
      sentImageIds.push(id);
      replies.push({
        type: 'image',
        candidateId: id,
        url: candidate.cvImageUrl.trim(),
        caption: buildCandidateImageCaption(candidate),
      });
    } else {
      missingImageIds.push(id);
      replies.push({
        type: 'text',
        text: formatCandidateCard({ candidate, matchType: 'EXACT', matchedCertTerms: [] }, { showName: true }),
      });
    }
  }

  const deliveredIds = [...sentImageIds, ...missingImageIds];
  if (deliveredIds.length === 0) {
    return {
      found: false,
      replies: [
        {
          type: 'text',
          text: `⚠️ No active profile found for *${notFoundIds.join(', ')}*.\n\n_Send *${primaryWakeWord}* (or tag me in a group) to explore available profiles._`,
        },
      ],
      lead: null,
    };
  }

  // Accumulate viewed/requested IDs so users can pick EMP-103, then EMP-102, then schedule for both or one.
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
      `✅ Shared CV profile image${sentImageIds.length > 1 ? 's' : ''} for *${sentImageIds.join(', ')}*.`,
    );
  }
  if (missingImageIds.length > 0) {
    closingParts.push(
      `ℹ️ Our representative will share the CV image for *${missingImageIds.join(', ')}* shortly.`,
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
      requirement: requirement || emptySession().requirement,
      matchedCandidateIds: keptMatched,
      selectedCandidateIds: combinedSelected,
      emailTargetIds: combinedSelected,
    },
    replies,
    lead: {
      type: 'CV_REQUEST',
      requirement: requirement || emptySession().requirement,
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

function buildSnapshotResponse({ matchedCandidates, requirement = null, config }) {
  const matchedIds = matchedCandidates.map((c) => c.candidateId);
  const platformLabel = formatPlatformLabel(matchedCandidates) || 'Tech';
  const heading = config?.groupName
    ? `${config.groupName} — Available ${platformLabel} Professionals`
    : `Available ${platformLabel} Professionals`;

  return {
    nextSession: {
      ...emptySession(),
      state: 'AWAITING_NEXT_ACTION',
      requirement: requirement || emptySession().requirement,
      matchedCandidateIds: matchedIds,
      selectedCandidateIds: [],
    },
    replies: [
      {
        type: 'full_list_image',
        heading,
        candidateIds: matchedIds,
        caption: buildSnapshotCaption(matchedCandidates, {
          requirement,
          groupName: config?.groupName || '',
        }),
      },
    ],
    lead: null,
  };
}

function runRequirementSearch({ parsedReq, candidates, config }) {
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
      },
      replies: [
        {
          type: 'text',
          text: [
            `⚠️ No active profiles matched *${formatRequirementSummary(parsedReq)}* right now.`,
            '',
            'What would you like to do?',
            '1. 🔎 Try another search',
            '2. 📞 Need Assistance (our representative will contact you)',
            '0. 🏠 Main Menu',
          ].join('\n'),
        },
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
    config,
  });
}

function buildEmailStep({ current, targetIds, includeInterviewSlots, preferredInterviewSlot = '', savedClientEmail = '' }) {
  const cleanSaved = String(savedClientEmail || '').trim().toLowerCase();
  if (cleanSaved) {
    return {
      nextSession: {
        ...current,
        state: 'AWAITING_EMAIL_CONFIRM',
        emailTargetIds: targetIds,
        includeInterviewSlots,
        preferredInterviewSlot,
        savedEmail: cleanSaved,
      },
      replies: [
        {
          type: 'text',
          text: [
            `✉️ Should we send the details & CV${targetIds.length > 1 ? 's' : ''} for *${targetIds.join(', ')}* to your saved email *${cleanSaved}*?`,
            `1. ✅ Yes, use *${cleanSaved}*`,
            '2. ✏️ Use a different email',
            '0. ❌ Cancel',
          ].join('\n'),
        },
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
      savedEmail: '',
    },
    replies: [
      {
        type: 'text',
        text: includeInterviewSlots
          ? `✅ Got it (*${preferredInterviewSlot}*). Now please share your *email address* so we can send the details, CV${targetIds.length > 1 ? 's' : ''}, and your requested slot.\n\n_Reply *0* to cancel._`
          : `✉️ Please share your *email address* so we can send the details and CV${targetIds.length > 1 ? 's' : ''} for *${targetIds.join(', ')}*.\n\n_Reply *0* to cancel._`,
      },
    ],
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
      },
      replies: [
        {
          type: 'text',
          text: `📅 Great! Scheduling for *${targetIds.join(', ')}*.\nPlease share your preferred interview date & time (example: *Tomorrow 3:00 PM IST* or *24 Dec, 11 AM - 1 PM*).\n\n_Reply *0* to cancel._`,
        },
      ],
      lead: null,
    };
  }
  return buildEmailStep({
    current,
    targetIds,
    includeInterviewSlots: false,
    preferredInterviewSlot: '',
    savedClientEmail,
  });
}

/**
 * Pure state-machine transition handler implementing the EdgeExa WhatsApp flowchart
 * with wake-up word gating, dynamic platform snapshots, multi-select backtracking,
 * session extend/close commands, and user-driven interview slot scheduling.
 */
export function handleBotMessage({ session, text, candidates, config }) {
  const current = session?.state ? session : emptySession();
  const clean = normalizeText(text);
  const lower = clean.toLowerCase();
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

  // When no session is active (DM), silently ignore anything without the wake-up word.
  if (current.state === 'NEW' && !config?.groupTriggered && !hasWakeWord) {
    return {
      ignore: true,
      nextSession: null,
      replies: [],
      lead: null,
    };
  }

  // Handle session warning commands ("extend 5", "10 min", "continue", "close") in any active state
  // (including AWAITING_SUPPORT_QUERY with strict matching) without colliding with menu numbers 1/2/3.
  if (current.state !== 'NEW') {
    const allowBareMinutes =
      Boolean(current.warnedAt) && current.state !== 'AWAITING_SUPPORT_QUERY';
    const extendCmd =
      parseExtendCommand(clean, { allowBareMinutes }) ||
      (hasWakeWord
        ? parseExtendCommand(stripWakePhrase(clean, wakeWords), { allowBareMinutes })
        : null);
    if (extendCmd?.action === 'extend') {
      return {
        nextSession: current,
        extendSessionMinutes: extendCmd.minutes,
        replies: [
          {
            type: 'text',
            text: `✅ Session extended by *${extendCmd.minutes} minutes*. Please continue where you left off!`,
          },
        ],
        lead: null,
      };
    }
    if (extendCmd?.action === 'close') {
      return {
        nextSession: emptySession(),
        replies: [{ type: 'text', text: buildClosingFooter(primaryWakeWord) }],
        lead: null,
      };
    }
  }

  // Entry / wake-up word handler
  if (
    current.state === 'NEW' ||
    (hasWakeWord &&
      current.state !== 'AWAITING_SUPPORT_QUERY' &&
      current.state !== 'AWAITING_INTERVIEW_SLOT' &&
      current.state !== 'AWAITING_EMAIL_CONFIRM' &&
      current.state !== 'AWAITING_EMAIL')
  ) {
    const afterWake = hasWakeWord ? stripWakePhrase(clean, wakeWords) : clean;

    const oneShotIds = extractCandidateIds(afterWake);
    if (oneShotIds.length > 0) {
      const result = buildCvDeliveryResult({
        selectedIds: oneShotIds,
        candidates: activeCandidates,
        requirement: emptySession().requirement,
        existingMatchedIds: activeCandidates.map((c) => c.candidateId),
        existingSelectedIds: [],
        maxProfiles: config.maxProfilesPerSearch || 10,
        primaryWakeWord,
      });
      return {
        nextSession: result.found
          ? result.nextSession
          : buildMenuEntry(config, activeCandidates).nextSession,
        replies: result.replies,
        lead: result.lead,
      };
    }

    const oneShotReq = parseRequirementInput(afterWake, { knownModules, knownOnly: true });
    if (oneShotReq) {
      return runRequirementSearch({ parsedReq: oneShotReq, candidates: activeCandidates, config });
    }

    return buildMenuEntry(config, activeCandidates);
  }

  // Direct employee ID lookup (e.g. "EMP-103" or "EMP-102, EMP-103") works across active states
  // except target/support/slot/email capture (where IDs have state-specific meaning).
  const directRequestedIds = extractCandidateIds(clean);
  if (
    current.state !== 'AWAITING_SUPPORT_QUERY' &&
    current.state !== 'AWAITING_INTERVIEW_TARGET' &&
    current.state !== 'AWAITING_INTERVIEW_SLOT' &&
    current.state !== 'AWAITING_EMAIL_CONFIRM' &&
    current.state !== 'AWAITING_EMAIL' &&
    directRequestedIds.length > 0
  ) {
    const result = buildCvDeliveryResult({
      selectedIds: directRequestedIds,
      candidates: activeCandidates,
      requirement: current.requirement,
      existingMatchedIds: current.matchedCandidateIds,
      existingSelectedIds: current.selectedCandidateIds,
      maxProfiles: config.maxProfilesPerSearch || 10,
      primaryWakeWord,
    });
    if (result.found) {
      return {
        nextSession: result.nextSession,
        replies: result.replies,
        lead: result.lead,
      };
    }
    return {
      nextSession: current,
      replies: result.replies,
      lead: null,
    };
  }

  // Allow greeting/menu/0 reset inside an active session.
  if (isGreetingOrReset(clean)) {
    return buildMenuEntry(config, activeCandidates);
  }

  // Group default 2-option menu: Available {Platform} Professionals (snapshot PNG) or Specific Need
  if (current.state === 'GROUP_MENU') {
    if (
      lower === '1' ||
      lower.includes('full') ||
      lower.includes('list') ||
      lower.includes('snapshot') ||
      lower.includes('available') ||
      lower === 'all'
    ) {
      if (activeCandidates.length === 0) {
        return {
          nextSession: emptySession(),
          replies: [
            {
              type: 'text',
              text: `⚠️ No active employee profiles are assigned to this group right now.\n\n${buildClosingFooter(primaryWakeWord)}`,
            },
          ],
          lead: null,
        };
      }
      return buildSnapshotResponse({
        matchedCandidates: activeCandidates,
        requirement: null,
        config,
      });
    }

    if (
      lower === '2' ||
      lower.includes('specific') ||
      lower.includes('need') ||
      lower.includes('search') ||
      lower.includes('filter') ||
      lower.includes('explore')
    ) {
      return {
        nextSession: { ...emptySession(), state: 'AWAITING_REQUIREMENT' },
        replies: [{ type: 'text', text: buildRequirementPromptText() }],
        lead: null,
      };
    }

    return {
      nextSession: current,
      replies: [{ type: 'text', text: buildGroupMenuText(config.groupMenuMessage, activeCandidates) }],
      lead: null,
    };
  }

  // DM Main menu selection
  if (current.state === 'MAIN_MENU') {
    if (lower === '1' || lower.includes('explore') || lower.includes('profile')) {
      return {
        nextSession: { ...emptySession(), state: 'AWAITING_REQUIREMENT' },
        replies: [{ type: 'text', text: buildRequirementPromptText() }],
        lead: null,
      };
    }

    if (lower === '2' || lower.includes('contact')) {
      return {
        nextSession: emptySession(),
        replies: [{ type: 'text', text: buildContactUsText(config.rep, primaryWakeWord) }],
        lead: {
          type: 'CONTACT_US',
          requirement: emptySession().requirement,
          candidateIds: [],
          queryText: '',
        },
      };
    }

    if (lower === '3' || lower.includes('help') || lower.includes('support')) {
      return {
        nextSession: { ...emptySession(), state: 'AWAITING_SUPPORT_QUERY' },
        replies: [
          {
            type: 'text',
            text: '🆘 Please share your query or question below, and our team will look into it.\n\n_Reply *0* to go back to the main menu._',
          },
        ],
        lead: null,
      };
    }

    return {
      nextSession: current,
      replies: [
        {
          type: 'text',
          text: [
            '⚠️ Sorry, I did not catch that option. Please reply with:',
            '1. 🔍 Explore Profiles',
            '2. 📞 Contact Us',
            '3. 🆘 Help & Support',
          ].join('\n'),
        },
      ],
      lead: null,
    };
  }

  // Collect Specific Need requirement -> returns Snapshot PNG (same flow as Option 1)
  if (current.state === 'AWAITING_REQUIREMENT') {
    const parsedReq = parseRequirementInput(clean, { knownModules });
    if (!parsedReq) {
      return {
        nextSession: current,
        replies: [
          {
            type: 'text',
            text: [
              '⚠️ I could not read your requirement. Please include a platform, module, experience, or role.',
              '',
              buildRequirementPromptText(),
            ].join('\n'),
          },
        ],
        lead: null,
      };
    }

    return runRequirementSearch({ parsedReq, candidates: activeCandidates, config });
  }

  // No-match follow-up menu
  if (current.state === 'AWAITING_NO_MATCH_ACTION') {
    if (lower === '1' || lower.includes('search') || lower.includes('try')) {
      return {
        nextSession: { ...emptySession(), state: 'AWAITING_REQUIREMENT' },
        replies: [{ type: 'text', text: buildRequirementPromptText() }],
        lead: null,
      };
    }
    if (lower === '2' || lower.includes('assist')) {
      return {
        nextSession: emptySession(),
        replies: [
          {
            type: 'text',
            text: `✅ Thank you! Our representative has received your requirement and will contact you shortly.\n\n${buildClosingFooter(primaryWakeWord)}`,
          },
        ],
        lead: {
          type: 'NEED_ASSISTANCE',
          requirement: current.requirement,
          candidateIds: [],
          queryText: '',
        },
      };
    }
    return {
      nextSession: current,
      replies: [
        {
          type: 'text',
          text: 'Please reply *1* to try another search, *2* for representative assistance, or *0* for the menu.',
        },
      ],
      lead: null,
    };
  }

  // After snapshot PNG: user picks specific ID(s), "all"/"1" for all CVs, or "2" to refine Specific Need
  if (current.state === 'AWAITING_NEXT_ACTION') {
    if (lower === '2' || lower.includes('specific') || lower.includes('need') || lower.includes('refine')) {
      return {
        nextSession: { ...emptySession(), state: 'AWAITING_REQUIREMENT' },
        replies: [{ type: 'text', text: buildRequirementPromptText() }],
        lead: null,
      };
    }

    if (lower === '1' || lower === 'all' || lower.includes('request cv') || lower.includes('cv')) {
      const allowedIds = (current.matchedCandidateIds || []).map((id) => id.toUpperCase());
      if (allowedIds.length === 0) {
        return {
          nextSession: { ...emptySession(), state: 'AWAITING_REQUIREMENT' },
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
        maxProfiles: config.maxProfilesPerSearch || 10,
        primaryWakeWord,
      });
      if (!result.found) {
        return { nextSession: current, replies: result.replies, lead: null };
      }
      return { nextSession: result.nextSession, replies: result.replies, lead: result.lead };
    }

    const firstId = (current.matchedCandidateIds || [])[0] || 'EMP-101';
    return {
      nextSession: current,
      replies: [
        {
          type: 'text',
          text: [
            `Reply with Employee ID(s) to get CV(s) — e.g. *${firstId}*`,
            '• *1* or *all* — send all shown CVs',
            '• *2* — refine with Specific Need',
            '• *0* — Menu',
          ].join('\n'),
        },
      ],
      lead: null,
    };
  }

  // Post-CV follow-up: Schedule Interview | Email CV Only | Back to List / Select Another | Close
  if (current.state === 'AWAITING_INTERVIEW_PROMPT') {
    const selectedIds =
      Array.isArray(current.selectedCandidateIds) && current.selectedCandidateIds.length > 0
        ? current.selectedCandidateIds
        : current.matchedCandidateIds || [];
    const matchedIds = Array.isArray(current.matchedCandidateIds) ? current.matchedCandidateIds : [];

    if (lower === '1' || lower.includes('yes') || lower.includes('schedule') || lower.includes('interview')) {
      if (selectedIds.length > 1) {
        return {
          nextSession: {
            ...current,
            state: 'AWAITING_INTERVIEW_TARGET',
            includeInterviewSlots: true,
          },
          replies: [
            {
              type: 'text',
              text: [
                '📅 Which employee(s) would you like to schedule an interview for?',
                `1. All (${selectedIds.join(', ')})`,
                `2. Or reply with specific ID(s), e.g. *${selectedIds[0]}*`,
              ].join('\n'),
            },
          ],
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

    if (lower === '2' || lower.includes('email') || lower.includes('only')) {
      if (selectedIds.length > 1) {
        return {
          nextSession: {
            ...current,
            state: 'AWAITING_INTERVIEW_TARGET',
            includeInterviewSlots: false,
          },
          replies: [
            {
              type: 'text',
              text: [
                '✉️ Which employee(s) should we include in the email?',
                `1. All (${selectedIds.join(', ')})`,
                `2. Or reply with specific ID(s), e.g. *${selectedIds[0]}*`,
              ].join('\n'),
            },
          ],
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
      (lower === '3' || lower.includes('back') || lower.includes('another') || lower.includes('list'))
    ) {
      const candidateMap = new Map(activeCandidates.map((c) => [c.candidateId.toUpperCase(), c]));
      const listToShow = matchedIds.map((id) => candidateMap.get(id.toUpperCase())).filter(Boolean);
      const platformLabel = formatPlatformLabel(listToShow) || 'Tech';
      const heading = config?.groupName
        ? `${config.groupName} — Available ${platformLabel} Professionals`
        : `Available ${platformLabel} Professionals`;
      return {
        nextSession: {
          ...current,
          state: 'AWAITING_NEXT_ACTION',
        },
        replies: [
          {
            type: 'full_list_image',
            heading,
            candidateIds: listToShow.map((c) => c.candidateId),
            caption: [
              `🔁 Here is the snapshot list again. _(Already selected: ${selectedIds.join(', ')})_`,
              'Reply with another Employee ID (e.g. *EMP-102*) to view it too, or *all*.',
            ].join('\n'),
          },
        ],
        lead: null,
      };
    }

    const isCloseChoice =
      (matchedIds.length > 0 && lower === '4') ||
      (matchedIds.length === 0 && lower === '3') ||
      lower.includes('no') ||
      lower.includes('nope') ||
      lower.includes('done') ||
      lower.includes('cancel') ||
      lower.includes('thanks') ||
      lower.includes('thank you');
    if (isCloseChoice) {
      return {
        nextSession: emptySession(),
        replies: [{ type: 'text', text: buildClosingFooter(primaryWakeWord) }],
        lead: null,
      };
    }

    return {
      nextSession: current,
      replies: [{ type: 'text', text: buildPostCvOptionsText(selectedIds, matchedIds) }],
      lead: null,
    };
  }

  // Choose All vs Specific employee(s) when multiple CVs were viewed/requested
  if (current.state === 'AWAITING_INTERVIEW_TARGET') {
    const poolIds =
      Array.isArray(current.selectedCandidateIds) && current.selectedCandidateIds.length > 0
        ? current.selectedCandidateIds
        : current.matchedCandidateIds || [];
    const poolSet = new Set(poolIds.map((id) => id.toUpperCase()));

    if (lower === '1' || lower === 'all' || lower.includes('all')) {
      return startEmailOrSlotFlow({
        current,
        targetIds: poolIds,
        includeInterviewSlots: Boolean(current.includeInterviewSlots),
        savedClientEmail: config?.savedClientEmail || '',
      });
    }

    const chosenIds = extractCandidateIds(clean).filter((id) => poolSet.has(id));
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
          text: `⚠️ Please reply *1* for all (${poolIds.join(', ')}) or send specific ID(s) from that list (e.g. *${poolIds[0]}*).`,
        },
      ],
      lead: null,
    };
  }

  // Capture user's own preferred interview date/time
  if (current.state === 'AWAITING_INTERVIEW_SLOT') {
    if (lower === 'cancel' || lower === 'skip' || lower === 'no') {
      return {
        nextSession: emptySession(),
        replies: [{ type: 'text', text: buildClosingFooter(primaryWakeWord) }],
        lead: null,
      };
    }

    if (!clean || clean.length < 3) {
      return {
        nextSession: current,
        replies: [
          {
            type: 'text',
            text: '⚠️ Please type your preferred date & time (example: *Tomorrow 3:00 PM IST*), or reply *0* to cancel.',
          },
        ],
        lead: null,
      };
    }

    const slot = clean.slice(0, 300);
    const targetIds =
      Array.isArray(current.emailTargetIds) && current.emailTargetIds.length > 0
        ? current.emailTargetIds
        : Array.isArray(current.selectedCandidateIds) && current.selectedCandidateIds.length > 0
          ? current.selectedCandidateIds
          : current.matchedCandidateIds || [];

    return buildEmailStep({
      current,
      targetIds,
      includeInterviewSlots: true,
      preferredInterviewSlot: slot,
      savedClientEmail: config?.savedClientEmail || '',
    });
  }

  // Confirm using the client's saved email or let them switch to a different email
  if (current.state === 'AWAITING_EMAIL_CONFIRM') {
    const targetIds =
      Array.isArray(current.emailTargetIds) && current.emailTargetIds.length > 0
        ? current.emailTargetIds
        : Array.isArray(current.selectedCandidateIds) && current.selectedCandidateIds.length > 0
          ? current.selectedCandidateIds
          : current.matchedCandidateIds || [];

    if (lower === '3' || lower === 'no' || lower === 'cancel' || lower === 'skip') {
      return {
        nextSession: emptySession(),
        replies: [{ type: 'text', text: buildClosingFooter(primaryWakeWord) }],
        lead: null,
      };
    }

    const typedNewEmail = extractEmail(clean);
    if (typedNewEmail) {
      return {
        nextSession: emptySession(),
        replies: [],
        lead: null,
        emailAction: {
          to: typedNewEmail,
          candidateIds: targetIds,
          includeInterviewSlots: Boolean(current.includeInterviewSlots),
          preferredInterviewSlot: current.preferredInterviewSlot || '',
          requirement: current.requirement,
          primaryWakeWord,
        },
      };
    }

    if (
      lower === '1' ||
      lower === 'yes' ||
      lower.includes('confirm') ||
      lower.includes('same')
    ) {
      const saved = String(current.savedEmail || config?.savedClientEmail || '').trim().toLowerCase();
      if (saved) {
        return {
          nextSession: emptySession(),
          replies: [],
          lead: null,
          emailAction: {
            to: saved,
            candidateIds: targetIds,
            includeInterviewSlots: Boolean(current.includeInterviewSlots),
            preferredInterviewSlot: current.preferredInterviewSlot || '',
            requirement: current.requirement,
            primaryWakeWord,
          },
        };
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
        },
        replies: [
          {
            type: 'text',
            text: '✏️ Please type the new email address you want us to use.\n\n_Reply *0* to cancel._',
          },
        ],
        lead: null,
      };
    }

    const saved = String(current.savedEmail || config?.savedClientEmail || '').trim().toLowerCase();
    return {
      nextSession: current,
      replies: [
        {
          type: 'text',
          text: [
            `Please reply with:`,
            `1. ✅ Yes, use *${saved}*`,
            '2. ✏️ Use a different email',
            '0. ❌ Cancel',
          ].join('\n'),
        },
      ],
      lead: null,
    };
  }

  // Capture user email and emit emailAction for transport layer
  if (current.state === 'AWAITING_EMAIL') {
    if (lower === 'no' || lower === 'cancel' || lower === 'skip') {
      return {
        nextSession: emptySession(),
        replies: [{ type: 'text', text: buildClosingFooter(primaryWakeWord) }],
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
            text: '⚠️ Please enter a valid email address (example: `name@company.com`), or reply *0* to cancel.',
          },
        ],
        lead: null,
      };
    }

    const targetIds =
      Array.isArray(current.emailTargetIds) && current.emailTargetIds.length > 0
        ? current.emailTargetIds
        : Array.isArray(current.selectedCandidateIds) && current.selectedCandidateIds.length > 0
          ? current.selectedCandidateIds
          : current.matchedCandidateIds || [];

    return {
      nextSession: emptySession(),
      replies: [],
      lead: null,
      emailAction: {
        to: email,
        candidateIds: targetIds,
        includeInterviewSlots: Boolean(current.includeInterviewSlots),
        preferredInterviewSlot: current.preferredInterviewSlot || '',
        requirement: current.requirement,
        primaryWakeWord,
      },
    };
  }

  // Branch 3: Help & Support query capture
  if (current.state === 'AWAITING_SUPPORT_QUERY') {
    if (!clean) {
      return {
        nextSession: current,
        replies: [{ type: 'text', text: '🆘 Please type your question so our executive can help you.' }],
        lead: null,
      };
    }

    return {
      nextSession: emptySession(),
      replies: [
        {
          type: 'text',
          text: `✅ Your query has been noted. Our executive will connect with you shortly over a call.\n\n${buildClosingFooter(primaryWakeWord)}`,
        },
      ],
      lead: {
        type: 'HELP_SUPPORT',
        requirement: emptySession().requirement,
        candidateIds: [],
        queryText: clean.slice(0, 2000),
      },
    };
  }

  return buildMenuEntry(config, activeCandidates);
}
