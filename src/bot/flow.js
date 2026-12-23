import {
  extractCandidateIds,
  extractEmail,
  isGreetingOrReset,
  matchesWakeWord,
  normalizeText,
  parseRequirementInput,
  stripWakePhrase,
} from './parser.js';
import { matchCandidates } from './matcher.js';

export const SHORT_REPLY_DELAY_MS = 5000;
export const LONG_REPLY_DELAY_MS = 10000;
export const LONG_REPLY_THRESHOLD = 250;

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

export function buildMainMenuText() {
  return [
    'Welcome to *EdgeExa*! We help you connect with vetted tech consultants quickly.',
    '',
    '*How can we help you?*',
    '1. Explore Profiles',
    '2. Contact Us',
    '3. Help & Support',
    '',
    '_Reply with 1, 2, or 3._',
  ].join('\n');
}

function buildRequirementPromptText() {
  return [
    'Please share your requirement (Modules, Experience & Role):',
    '',
    'Example:',
    'Modules: ITSM, IRM',
    'Experience: 5-7 years',
    'Role: Specialist',
    '',
    '_You can also type it in one line, e.g. `ITSM, 5+ years, Specialist`._',
    '_Reply *0* to go back to the main menu._',
  ].join('\n');
}

function buildClosingFooter(primaryWakeWord = 'edgeexa') {
  return `_Thank you for connecting with EdgeExa! Send *${primaryWakeWord}* anytime to start again._`;
}

function buildContactUsText(rep, primaryWakeWord) {
  const header = rep.role ? `*${rep.name}* (${rep.role})` : `*${rep.name}*`;
  const lines = [
    'You can reach our representative directly:',
    '',
    header,
    `Phone / WhatsApp: ${rep.phone}`,
  ];
  if (rep.email) lines.push(`Email: ${rep.email}`);
  if (rep.hours) lines.push(`Hours: ${rep.hours}`);
  lines.push('', buildClosingFooter(primaryWakeWord));
  return lines.join('\n');
}

function formatRequirementSummary(req) {
  const parts = [];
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
    `*Candidate #${candidate.candidateId}${headerName}*`,
    `• Specialty: ${candidate.title || candidate.roleLabel || 'ServiceNow Specialist'}`,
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

export function buildGroupMenuText(customText = '') {
  const clean = typeof customText === 'string' ? customText.trim() : '';
  if (clean) return clean;
  return [
    'Welcome to *EdgeExa*! How can we help you?',
    '',
    '1. Full List _(view summary image of available profiles)_',
    '2. Specific Profile _(search by modules/experience or send an ID like EMP-101)_',
    '',
    '_Reply with 1 or 2._',
  ].join('\n');
}

function buildMenuEntry(config) {
  if (config?.isGroupSession) {
    return {
      nextSession: { ...emptySession(), state: 'GROUP_MENU' },
      replies: [{ type: 'text', text: buildGroupMenuText(config.groupMenuMessage) }],
      lead: null,
    };
  }
  return {
    nextSession: { ...emptySession(), state: 'MAIN_MENU' },
    replies: [{ type: 'text', text: buildMainMenuText() }],
    lead: null,
  };
}

function buildInterviewPromptText() {
  return [
    'Would you like to request an interview slot via email?',
    '1. Yes — share my preferred date/time & email',
    '2. Email CV & details only',
    '3. No, thanks',
  ].join('\n');
}

function emptySession() {
  return {
    state: 'NEW',
    requirement: { raw: '', modules: [], experienceMin: null, experienceMax: null, role: '' },
    matchedCandidateIds: [],
    selectedCandidateIds: [],
    includeInterviewSlots: false,
    preferredInterviewSlot: '',
  };
}

function buildCandidateImageCaption(candidate) {
  const lines = [
    `*${candidate.candidateId} — ${candidate.name}*`,
    candidate.title || candidate.roleLabel || '',
    `Modules: ${(candidate.modules || []).join(', ') || 'N/A'}`,
    `Exp: ${candidate.serviceNowExperience || `${candidate.experienceYearsMin}+ Years`} | Availability: ${candidate.availability || 'On request'}`,
    `Location: ${candidate.location || 'Remote'} | Shift: ${candidate.workShift || 'Flexible'}`,
  ].filter(Boolean);

  if (candidate.certifications?.length) {
    lines.push(`Certifications: ${candidate.certifications.join(', ')}`);
  }
  if (candidate.summary) {
    lines.push('', candidate.summary);
  }

  const caption = lines.join('\n');
  // WhatsApp image captions have a 1024-character hard limit.
  return caption.length > 1000 ? `${caption.slice(0, 997)}...` : caption;
}

function buildCvDeliveryResult({
  selectedIds,
  candidates,
  requirement,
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
          text: `No active profile found for *${notFoundIds.join(', ')}*.\n\n_Send *${primaryWakeWord}* anytime to explore available profiles._`,
        },
      ],
      lead: null,
    };
  }

  const closingParts = [];
  if (sentImageIds.length > 0) {
    closingParts.push(
      `Shared CV profile image${sentImageIds.length > 1 ? 's' : ''} for *${sentImageIds.join(', ')}*.`,
    );
  }
  if (missingImageIds.length > 0) {
    closingParts.push(
      `Our representative will share the CV image for *${missingImageIds.join(', ')}* shortly.`,
    );
  } else {
    closingParts.push('Our representative has been notified if you need any additional details.');
  }
  if (notFoundIds.length > 0) {
    closingParts.push(`(No active profile found for: ${notFoundIds.join(', ')})`);
  }
  closingParts.push('', buildInterviewPromptText());

  replies.push({ type: 'text', text: closingParts.join('\n') });

  return {
    found: true,
    nextSession: {
      ...emptySession(),
      state: 'AWAITING_INTERVIEW_PROMPT',
      requirement: requirement || emptySession().requirement,
      matchedCandidateIds: deliveredIds,
      selectedCandidateIds: deliveredIds,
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

function runRequirementSearch({ parsedReq, candidates, config }) {
  const matches = matchCandidates(candidates, parsedReq, {
    limit: config.maxProfilesPerSearch || 5,
  });

  if (matches.length === 0) {
    return {
      nextSession: {
        state: 'AWAITING_NO_MATCH_ACTION',
        requirement: parsedReq,
        matchedCandidateIds: [],
      },
      replies: [
        {
          type: 'text',
          text: [
            `No active profiles matched *${formatRequirementSummary(parsedReq)}* right now.`,
            '',
            'What would you like to do?',
            '1. Try another search',
            '2. Need Assistance (our representative will contact you)',
            '0. Main Menu',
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

  const cards = matches.map((m) =>
    formatCandidateCard(m, { showName: Boolean(config.showNameInSummary) }),
  );
  const matchedIds = matches.map((m) => m.candidate.candidateId);

  const intro = `We found *${matches.length}* relevant profile${matches.length > 1 ? 's' : ''} for *${formatRequirementSummary(parsedReq)}*:`;
  const nextAction = [
    '*Select Next Action:*',
    matchedIds.length > 1
      ? `1. Request CV _(reply *1* for all, or send an ID like *${matchedIds[0]}*)_`
      : `1. Request CV _(or reply *${matchedIds[0]}*)_`,
    '2. Need Assistance',
    '0. Main Menu',
  ].join('\n');

  return {
    nextSession: {
      state: 'AWAITING_NEXT_ACTION',
      requirement: parsedReq,
      matchedCandidateIds: matchedIds,
    },
    replies: [
      {
        type: 'text',
        text: [intro, '', ...cards.flatMap((card) => [card, '']), nextAction].join('\n'),
      },
    ],
    lead: null,
  };
}

/**
 * Pure state-machine transition handler implementing the EdgeExa WhatsApp flowchart
 * with wake-up word gating and one-shot natural search support.
 *
 * @param {object} params
 * @param {object} params.session - Current persisted session state
 * @param {string} params.text - Raw incoming message text
 * @param {Array<object>} params.candidates - Active candidate records
 * @param {object} params.config - Bot config ({ rep, showNameInSummary, maxProfilesPerSearch, wakeWords })
 * @returns {{ ignore?: boolean, nextSession: object|null, replies: Array<object>, lead: object|null }}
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

  // When no session is active (DM), silently ignore anything without the wake-up word.
  // For enabled groups, the transport layer already verified (@mention OR wake-up word).
  if (current.state === 'NEW' && !config?.groupTriggered && !hasWakeWord) {
    return {
      ignore: true,
      nextSession: null,
      replies: [],
      lead: null,
    };
  }

  // Entry / wake-up word handler (works for new sessions, enabled group triggers, and
  // restarts/one-shot queries mid-session except while capturing freeform support text, slot, or email).
  if (
    current.state === 'NEW' ||
    (hasWakeWord &&
      current.state !== 'AWAITING_SUPPORT_QUERY' &&
      current.state !== 'AWAITING_INTERVIEW_SLOT' &&
      current.state !== 'AWAITING_EMAIL')
  ) {
    const afterWake = hasWakeWord ? stripWakePhrase(clean, wakeWords) : clean;

    const oneShotIds = extractCandidateIds(afterWake);
    if (oneShotIds.length > 0) {
      const result = buildCvDeliveryResult({
        selectedIds: oneShotIds,
        candidates,
        requirement: emptySession().requirement,
        maxProfiles: config.maxProfilesPerSearch || 5,
        primaryWakeWord,
      });
      return {
        nextSession: result.found ? result.nextSession : buildMenuEntry(config).nextSession,
        replies: result.replies,
        lead: result.lead,
      };
    }

    const oneShotReq = parseRequirementInput(afterWake, { knownModules, knownOnly: true });
    if (oneShotReq) {
      return runRequirementSearch({ parsedReq: oneShotReq, candidates, config });
    }

    return buildMenuEntry(config);
  }

  // Direct employee ID lookup (e.g. "EMP-103") works inside any active state except support/slot/email capture.
  const directRequestedIds = extractCandidateIds(clean);
  if (
    current.state !== 'AWAITING_SUPPORT_QUERY' &&
    current.state !== 'AWAITING_INTERVIEW_SLOT' &&
    current.state !== 'AWAITING_EMAIL' &&
    directRequestedIds.length > 0
  ) {
    const result = buildCvDeliveryResult({
      selectedIds: directRequestedIds,
      candidates,
      requirement: current.requirement,
      maxProfiles: config.maxProfilesPerSearch || 5,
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
    return buildMenuEntry(config);
  }

  // Group default 2-option menu: Full List (generated image) or Specific Profile
  if (current.state === 'GROUP_MENU') {
    if (lower === '1' || lower.includes('full') || lower.includes('list') || lower === 'all') {
      const activeList = (Array.isArray(candidates) ? candidates : []).filter(
        (c) => c && c.active !== false,
      );
      if (activeList.length === 0) {
        return {
          nextSession: emptySession(),
          replies: [
            {
              type: 'text',
              text: `No active employee profiles are assigned to this group right now.\n\n${buildClosingFooter(primaryWakeWord)}`,
            },
          ],
          lead: null,
        };
      }

      const ids = activeList.map((c) => c.candidateId);
      const heading = config.groupName
        ? `${config.groupName} — Available Profiles`
        : 'Available Profiles';
      const firstId = ids[0] || 'EMP-101';

      return {
        nextSession: {
          ...emptySession(),
          state: 'AWAITING_NEXT_ACTION',
          matchedCandidateIds: ids,
        },
        replies: [
          {
            type: 'full_list_image',
            heading,
            caption: [
              `Here is the full list of *${activeList.length}* available profile${activeList.length > 1 ? 's' : ''}.`,
              '',
              `Reply with an Employee ID (e.g. *${firstId}*) to get the CV & full details, or reply *0* for the menu.`,
            ].join('\n'),
          },
        ],
        lead: null,
      };
    }

    if (
      lower === '2' ||
      lower.includes('specific') ||
      lower.includes('search') ||
      lower.includes('profile') ||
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
      replies: [{ type: 'text', text: buildGroupMenuText(config.groupMenuMessage) }],
      lead: null,
    };
  }

  // Branch 2: Main menu selection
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
            text: 'Please share your query or question below, and our team will look into it.\n\n_Reply *0* to go back to the main menu._',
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
            'Sorry, I did not catch that option. Please reply with:',
            '1. Explore Profiles',
            '2. Contact Us',
            '3. Help & Support',
          ].join('\n'),
        },
      ],
      lead: null,
    };
  }

  // Branch 1 — Step 3/4/5: Collect requirement, search candidates, display results
  if (current.state === 'AWAITING_REQUIREMENT') {
    const parsedReq = parseRequirementInput(clean, { knownModules });
    if (!parsedReq) {
      return {
        nextSession: current,
        replies: [
          {
            type: 'text',
            text: [
              'I could not read your requirement. Please include at least a module name, experience, or role.',
              '',
              buildRequirementPromptText(),
            ].join('\n'),
          },
        ],
        lead: null,
      };
    }

    return runRequirementSearch({ parsedReq, candidates, config });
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
            text: `Thank you! Our representative has received your requirement and will contact you shortly.\n\n${buildClosingFooter(primaryWakeWord)}`,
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
          text: 'Please reply *1* to try another search, *2* for representative assistance, or *0* for the main menu.',
        },
      ],
      lead: null,
    };
  }

  // Branch 1 — Step 6: Request CV or Need Assistance
  if (current.state === 'AWAITING_NEXT_ACTION') {
    const wantsCv =
      lower === '1' ||
      lower.startsWith('1 ') ||
      lower.includes('request cv') ||
      lower.includes('cv');

    if (wantsCv) {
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
        candidates,
        requirement: current.requirement,
        maxProfiles: config.maxProfilesPerSearch || 5,
        primaryWakeWord,
      });

      if (!result.found) {
        return {
          nextSession: current,
          replies: result.replies,
          lead: null,
        };
      }

      return {
        nextSession: result.nextSession,
        replies: result.replies,
        lead: result.lead,
      };
    }

    if (lower === '2' || lower.includes('need assistance') || lower.includes('assist')) {
      return {
        nextSession: emptySession(),
        replies: [
          {
            type: 'text',
            text: `Thank you! Our representative will contact you shortly to assist with your requirement.\n\n${buildClosingFooter(primaryWakeWord)}`,
          },
        ],
        lead: {
          type: 'NEED_ASSISTANCE',
          requirement: current.requirement,
          candidateIds: current.matchedCandidateIds || [],
          queryText: '',
        },
      };
    }

    return {
      nextSession: current,
      replies: [
        {
          type: 'text',
          text: [
            'Please select your next action:',
            `1. Request CV (${(current.matchedCandidateIds || []).join(', ')})`,
            '2. Need Assistance',
            '0. Main Menu',
          ].join('\n'),
        },
      ],
      lead: null,
    };
  }

  // Post-CV follow-up: let the user share their own preferred interview date/time or email CV only
  if (current.state === 'AWAITING_INTERVIEW_PROMPT') {
    const selectedIds =
      Array.isArray(current.selectedCandidateIds) && current.selectedCandidateIds.length > 0
        ? current.selectedCandidateIds
        : current.matchedCandidateIds || [];

    if (lower === '1' || lower.includes('yes') || lower.includes('slot') || lower.includes('interview')) {
      return {
        nextSession: {
          ...current,
          state: 'AWAITING_INTERVIEW_SLOT',
          selectedCandidateIds: selectedIds,
          includeInterviewSlots: true,
          preferredInterviewSlot: '',
        },
        replies: [
          {
            type: 'text',
            text: 'Please share your preferred interview date & time (example: *Tomorrow 3:00 PM IST* or *24 Dec, 11 AM - 1 PM*).\n\n_Reply *0* to cancel._',
          },
        ],
        lead: null,
      };
    }

    if (lower === '2' || lower.includes('email') || lower.includes('only')) {
      return {
        nextSession: {
          ...current,
          state: 'AWAITING_EMAIL',
          selectedCandidateIds: selectedIds,
          includeInterviewSlots: false,
          preferredInterviewSlot: '',
        },
        replies: [
          {
            type: 'text',
            text: 'Please share your email address so we can send the employee details and CV.\n\n_Reply *0* to cancel._',
          },
        ],
        lead: null,
      };
    }

    if (
      lower === '3' ||
      lower.includes('no') ||
      lower.includes('nope') ||
      lower.includes('cancel') ||
      lower.includes('thanks') ||
      lower.includes('thank you')
    ) {
      return {
        nextSession: emptySession(),
        replies: [{ type: 'text', text: buildClosingFooter(primaryWakeWord) }],
        lead: null,
      };
    }

    return {
      nextSession: current,
      replies: [{ type: 'text', text: buildInterviewPromptText() }],
      lead: null,
    };
  }

  // Capture the user's own preferred interview date/time before asking for email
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
            text: 'Please type your preferred date & time (example: *Tomorrow 3:00 PM IST*), or reply *0* to cancel.',
          },
        ],
        lead: null,
      };
    }

    const slot = clean.slice(0, 300);
    return {
      nextSession: {
        ...current,
        state: 'AWAITING_EMAIL',
        includeInterviewSlots: true,
        preferredInterviewSlot: slot,
      },
      replies: [
        {
          type: 'text',
          text: `Got it (*${slot}*). Now please share your email address so we can send the employee details, CV, and your requested slot.\n\n_Reply *0* to cancel._`,
        },
      ],
      lead: null,
    };
  }

  // Capture user email and return an emailAction for the transport layer to send via Gmail SMTP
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
            text: 'Please enter a valid email address (example: `name@company.com`), or reply *0* to cancel.',
          },
        ],
        lead: null,
      };
    }

    const selectedIds =
      Array.isArray(current.selectedCandidateIds) && current.selectedCandidateIds.length > 0
        ? current.selectedCandidateIds
        : current.matchedCandidateIds || [];

    return {
      nextSession: emptySession(),
      replies: [],
      lead: null,
      emailAction: {
        to: email,
        candidateIds: selectedIds,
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
        replies: [{ type: 'text', text: 'Please type your question so our executive can help you.' }],
        lead: null,
      };
    }

    return {
      nextSession: emptySession(),
      replies: [
        {
          type: 'text',
          text: `Your query has been noted. Our executive will connect with you shortly over a call.\n\n${buildClosingFooter(primaryWakeWord)}`,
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

  // Fallback for unexpected state values
  return {
    nextSession: { ...emptySession(), state: 'MAIN_MENU' },
    replies: [{ type: 'text', text: buildMainMenuText() }],
    lead: null,
  };
}
