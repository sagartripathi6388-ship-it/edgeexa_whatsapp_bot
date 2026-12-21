import { extractCandidateIds, isGreetingOrReset, normalizeText, parseRequirementInput } from './parser.js';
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
  if (reply.type === 'image') return longMs;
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

function buildContactUsText(rep) {
  const header = rep.role ? `*${rep.name}* (${rep.role})` : `*${rep.name}*`;
  const lines = [
    'You can reach our representative directly:',
    '',
    header,
    `Phone / WhatsApp: ${rep.phone}`,
  ];
  if (rep.email) lines.push(`Email: ${rep.email}`);
  if (rep.hours) lines.push(`Hours: ${rep.hours}`);
  lines.push('', '_Type *menu* anytime to start again._');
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

function emptySession() {
  return {
    state: 'NEW',
    requirement: { raw: '', modules: [], experienceMin: null, experienceMax: null, role: '' },
    matchedCandidateIds: [],
  };
}

/**
 * Pure state-machine transition handler implementing the EdgeExa WhatsApp flowchart.
 *
 * @param {object} params
 * @param {object} params.session - Current persisted session state
 * @param {string} params.text - Raw incoming message text
 * @param {Array<object>} params.candidates - Active candidate records
 * @param {object} params.config - Bot config ({ rep, showNameInSummary, maxProfilesPerSearch })
 * @returns {{ nextSession: object, replies: Array<object>, lead: object|null }}
 */
export function handleBotMessage({ session, text, candidates, config }) {
  const current = session?.state ? session : emptySession();
  const clean = normalizeText(text);
  const lower = clean.toLowerCase();

  // Always allow greeting/menu/0 reset from any state (except capturing a genuine support message starting with text).
  if (current.state === 'NEW' || isGreetingOrReset(clean)) {
    return {
      nextSession: { ...emptySession(), state: 'MAIN_MENU' },
      replies: [{ type: 'text', text: buildMainMenuText() }],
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
        replies: [{ type: 'text', text: buildContactUsText(config.rep) }],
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
    const parsedReq = parseRequirementInput(clean);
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
        ? `1. Request CV _(reply *1* for all, or *1 ${matchedIds[0]}* for a specific profile)_`
        : `1. Request CV (${matchedIds[0]})`,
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
            text: 'Thank you! Our representative has received your requirement and will contact you shortly.\n\n_Type *menu* anytime to start again._',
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
    const requestedIds = extractCandidateIds(clean);
    const wantsCv =
      lower === '1' ||
      lower.startsWith('1 ') ||
      lower.includes('request cv') ||
      lower.includes('cv') ||
      requestedIds.length > 0;

    if (wantsCv) {
      const allowedSet = new Set((current.matchedCandidateIds || []).map((id) => id.toUpperCase()));
      const selectedIds =
        requestedIds.length > 0
          ? requestedIds.filter((id) => allowedSet.has(id))
          : [...allowedSet];

      if (selectedIds.length === 0) {
        return {
          nextSession: current,
          replies: [
            {
              type: 'text',
              text: `Please choose from the matched profile IDs: ${[...allowedSet].join(', ')}. Example: *1 ${[...allowedSet][0]}*`,
            },
          ],
          lead: null,
        };
      }

      const candidateMap = new Map(
        (Array.isArray(candidates) ? candidates : []).map((c) => [
          String(c.candidateId).toUpperCase(),
          c,
        ]),
      );

      const replies = [];
      const missingImageIds = [];
      const sentImageIds = [];

      for (const id of selectedIds.slice(0, config.maxProfilesPerSearch || 5)) {
        const candidate = candidateMap.get(id);
        if (candidate && candidate.active !== false && isSafeHttpsUrl(candidate.cvImageUrl)) {
          sentImageIds.push(id);
          replies.push({
            type: 'image',
            candidateId: id,
            url: candidate.cvImageUrl.trim(),
            caption: `*${candidate.candidateId} — ${candidate.name}*\n${candidate.title || candidate.roleLabel || ''}\nModules: ${(candidate.modules || []).join(', ')} | Exp: ${candidate.serviceNowExperience || `${candidate.experienceYearsMin}+ Years`} | Availability: ${candidate.availability || 'On request'}`,
          });
        } else {
          missingImageIds.push(id);
        }
      }

      const closingParts = [];
      if (sentImageIds.length > 0) {
        closingParts.push(
          `Shared CV profile image${sentImageIds.length > 1 ? 's' : ''} for *${sentImageIds.join(', ')}*.`,
        );
      }
      if (missingImageIds.length > 0) {
        closingParts.push(
          `Our representative will share the CV for *${missingImageIds.join(', ')}* shortly.`,
        );
      } else {
        closingParts.push('Our representative has been notified if you need any additional details.');
      }
      closingParts.push('', '_Type *menu* anytime to start again._');

      replies.push({ type: 'text', text: closingParts.join('\n') });

      return {
        nextSession: emptySession(),
        replies,
        lead: {
          type: 'CV_REQUEST',
          requirement: current.requirement,
          candidateIds: [...sentImageIds, ...missingImageIds],
          queryText: '',
        },
      };
    }

    if (lower === '2' || lower.includes('need assistance') || lower.includes('assist')) {
      return {
        nextSession: emptySession(),
        replies: [
          {
            type: 'text',
            text: 'Thank you! Our representative will contact you shortly to assist with your requirement.\n\n_Type *menu* anytime to start again._',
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
          text: 'Your query has been noted. Our executive will connect with you shortly over a call.\n\n_Type *menu* anytime to start again._',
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
