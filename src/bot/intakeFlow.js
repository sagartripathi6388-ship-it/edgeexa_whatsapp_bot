import { isSafeHttpsUrl } from './flow.js';
import { extractCandidateIds, normalizeText } from './parser.js';

export const INTAKE_STATES = new Set([
  'INTAKE_MENU',
  'INTAKE_AWAITING_CV',
  'INTAKE_SNAPSHOT_LOOKUP',
]);

export function buildIntakeMenuText() {
  return [
    '👋 *EdgeExa HR Assistant* — How may I help you?',
    '',
    '1. 📄 *Upload CV* _(PDF or Word .docx only)_',
    '2. 📸 *View Employee Snapshot* _(search by Name, ID, or list)_',
    '',
    '_Reply with *1* or *2* (or *0* to close)._',
  ].join('\n');
}

export function buildIntakePermissionDeniedText() {
  return [
    '🙏 Thank you for reaching out. You currently don\'t have permission to upload CVs in this group.',
    'Please contact the *Admin* to turn on CV upload access for your number in the Admin Panel.',
    '',
    '_You can still reply *2* to view employee snapshots, or *0* to close._',
  ].join('\n');
}

export function buildIntakeUploadPromptText() {
  return [
    '📄 Please send the candidate\'s CV as a *PDF (.pdf)* or *Word (.docx)* file.',
    '_(Max 10 MB • Only PDF and Word .docx files are accepted)_',
    '',
    '• *back* — HR Menu',
    '• *0* / *close* — Close Session',
  ].join('\n');
}

export function buildIntakeWrongFileText() {
  return [
    '⚠️ Only *PDF (.pdf)* and *Word (.docx)* files are accepted for CV upload.',
    'Please send the candidate\'s CV in `.pdf` or `.docx` format.',
    '',
    '• *back* — HR Menu',
    '• *0* / *close* — Close Session',
  ].join('\n');
}

export function buildIntakeLookupPromptText({ prefix = '' } = {}) {
  const lines = [];
  if (prefix) {
    lines.push(prefix, '');
  }
  lines.push(
    '📸 Would you like to view any employee\'s *Profile Snapshot*?',
    '• Reply with *Name* (e.g. _Narendra_) or *ID* (e.g. _101_ / _EMP-101_)',
    '• Reply *list* to view all active employees',
    '• Reply *1* to upload another CV',
    '• Reply *0* / *no* to close',
  );
  return lines.join('\n');
}

export function buildIntakeCloseText() {
  return '🙏 Thank you. Tag me in this group anytime to upload a CV or view employee snapshots.';
}

export function buildIntakeCandidateCaption(candidate) {
  const lines = [
    `👤 *${candidate.candidateId} — ${candidate.name}*`,
    `${candidate.platform || 'ServiceNow'} • ${candidate.title || candidate.roleLabel || 'Specialist'}`,
    `🧩 Modules: ${(candidate.modules || []).join(', ') || 'N/A'}`,
    `💼 Exp: ${candidate.serviceNowExperience || `${candidate.experienceYearsMin ?? 0}+ Years`} | Availability: ${candidate.availability || 'Immediate'}`,
    `📍 Location: ${candidate.location || 'Remote'} | Shift: ${candidate.workShift || 'Flexible'}`,
  ];
  if (candidate.certifications?.length) {
    lines.push(`🏅 Certifications: ${candidate.certifications.join(', ')}`);
  }
  if (candidate.summary) {
    lines.push('', candidate.summary);
  }
  const caption = lines.join('\n');
  return caption.length > 1000 ? `${caption.slice(0, 997)}...` : caption;
}

export function buildIntakeCreatedText(candidate) {
  const mods = (candidate.modules || []).join(', ') || '—';
  const exp = candidate.serviceNowExperience || `${candidate.experienceYearsMin ?? 0}+ Years`;
  const avail = candidate.availability || 'Immediate';
  const prefix = [
    `✅ Employee created: *${candidate.candidateId} — ${candidate.name}*`,
    `${candidate.platform || 'ServiceNow'} • ${mods} • ${exp} • ${avail}`,
  ].join('\n');
  return buildIntakeLookupPromptText({ prefix });
}

export function isIntakeUploaderAllowed({
  groupConfig,
  senderPhoneDigits = '',
  fromMe = false,
}) {
  if (!groupConfig) return false;
  if (fromMe) {
    return groupConfig.intakeAllowFromMe !== false;
  }
  const cleanDigits = String(senderPhoneDigits || '').replace(/\D/g, '');
  if (!cleanDigits) return false;
  const allowedList = Array.isArray(groupConfig.intakeAllowedPhones)
    ? groupConfig.intakeAllowedPhones.map((p) => String(p || '').replace(/\D/g, '')).filter(Boolean)
    : [];
  return allowedList.some((allowed) => allowed === cleanDigits || allowed.endsWith(cleanDigits) || cleanDigits.endsWith(allowed));
}

function buildSnapshotReplies(selectedCandidates) {
  const replies = [];
  for (const c of selectedCandidates.slice(0, 5)) {
    const id = String(c.candidateId).toUpperCase();
    if (isSafeHttpsUrl(c.cvImageUrl)) {
      replies.push(
        { type: 'image', candidateId: id, url: c.cvImageUrl.trim() },
        { type: 'text', text: buildIntakeCandidateCaption(c) },
      );
    } else {
      replies.push(
        { type: 'generated_snapshot', candidateId: id },
        { type: 'text', text: buildIntakeCandidateCaption(c) },
      );
    }
  }
  replies.push({
    type: 'text',
    text: buildIntakeLookupPromptText(),
  });
  return replies;
}

/**
 * Pure HR / CV Intake group state machine (zero leads, zero spokesperson, zero salaryRange).
 * Returns `{ ignore?, nextState, replies, action? }`.
 * `action` is `'INGEST_DOCUMENT'` when the caller should download & ingest the attached PDF/DOCX.
 */
export function handleIntakeMessage({
  sessionState = 'NEW',
  text = '',
  groupTriggered = false,
  canUpload = false,
  attachmentKind = 'none', // 'none' | 'document' | 'unsupported'
  candidates = [],
}) {
  const activeCandidates = (Array.isArray(candidates) ? candidates : []).filter(
    (c) => c && c.active !== false,
  );
  const clean = normalizeText(text);
  const lower = clean.toLowerCase().replace(/[.)]+$/, '').trim();
  const inActiveIntake = INTAKE_STATES.has(sessionState);

  // Outside an active session, ignore everything unless the bot is @tagged.
  if (!inActiveIntake && !groupTriggered) {
    return { ignore: true, nextState: 'NEW', replies: [] };
  }

  // Direct attachment handling when tagged OR inside upload/menu/lookup states.
  if (attachmentKind === 'document') {
    if (!canUpload) {
      return {
        nextState: 'INTAKE_MENU',
        replies: [{ type: 'text', text: buildIntakePermissionDeniedText() }],
      };
    }
    return {
      nextState: 'INTAKE_AWAITING_CV',
      action: 'INGEST_DOCUMENT',
      replies: [],
    };
  }

  if (attachmentKind === 'unsupported') {
    if (!canUpload && (sessionState === 'INTAKE_AWAITING_CV' || groupTriggered)) {
      return {
        nextState: 'INTAKE_MENU',
        replies: [{ type: 'text', text: buildIntakePermissionDeniedText() }],
      };
    }
    return {
      nextState: 'INTAKE_AWAITING_CV',
      replies: [{ type: 'text', text: buildIntakeWrongFileText() }],
    };
  }

  // Global close/menu commands inside active HR session.
  if (inActiveIntake) {
    if (
      ['0', 'abort', 'abort session', 'close', 'done', 'exit', 'no', 'nope', 'skip', 'cancel'].includes(
        lower,
      )
    ) {
      return {
        nextState: 'NEW',
        replies: [{ type: 'text', text: buildIntakeCloseText() }],
      };
    }
    if (['back', 'menu', 'main menu', 'home', 'start over'].includes(lower)) {
      return {
        nextState: 'INTAKE_MENU',
        replies: [{ type: 'text', text: buildIntakeMenuText() }],
      };
    }
  }

  // Entry trigger (@tag without document) opens the 2-option HR Menu.
  if (!inActiveIntake || (groupTriggered && (!clean || /^(?:hi|hello|hey|namaste|start|menu)$/i.test(lower)))) {
    return {
      nextState: 'INTAKE_MENU',
      replies: [{ type: 'text', text: buildIntakeMenuText() }],
    };
  }

  // 2-option HR Menu
  if (sessionState === 'INTAKE_MENU') {
    if (lower === '1' || /^(?:upload|upload\s+cv|cv|add|add\s+employee|new\s+cv)$/i.test(lower)) {
      if (!canUpload) {
        return {
          nextState: 'INTAKE_MENU',
          replies: [{ type: 'text', text: buildIntakePermissionDeniedText() }],
        };
      }
      return {
        nextState: 'INTAKE_AWAITING_CV',
        replies: [{ type: 'text', text: buildIntakeUploadPromptText() }],
      };
    }
    if (
      lower === '2' ||
      /^(?:view|snapshot|snapshots|details|search|list|find|employee\s+snapshot|employee\s+details)$/i.test(
        lower,
      )
    ) {
      return {
        nextState: 'INTAKE_SNAPSHOT_LOOKUP',
        replies: [{ type: 'text', text: buildIntakeLookupPromptText() }],
      };
    }
    return {
      nextState: 'INTAKE_MENU',
      replies: [{ type: 'text', text: buildIntakeMenuText() }],
    };
  }

  // Waiting for PDF / Word file (plain text sent instead of file).
  if (sessionState === 'INTAKE_AWAITING_CV') {
    if (!canUpload) {
      return {
        nextState: 'INTAKE_MENU',
        replies: [{ type: 'text', text: buildIntakePermissionDeniedText() }],
      };
    }
    return {
      nextState: 'INTAKE_AWAITING_CV',
      replies: [{ type: 'text', text: buildIntakeWrongFileText() }],
    };
  }

  // Snapshot lookup by list, ID, or Name.
  if (sessionState === 'INTAKE_SNAPSHOT_LOOKUP') {
    if (lower === '1' || /^(?:upload|upload\s+cv|add\s+cv)$/i.test(lower)) {
      if (!canUpload) {
        return {
          nextState: 'INTAKE_MENU',
          replies: [{ type: 'text', text: buildIntakePermissionDeniedText() }],
        };
      }
      return {
        nextState: 'INTAKE_AWAITING_CV',
        replies: [{ type: 'text', text: buildIntakeUploadPromptText() }],
      };
    }

    if (/^(?:list|all|full\s+list|employees|profiles|bench)$/i.test(lower)) {
      if (activeCandidates.length === 0) {
        return {
          nextState: 'INTAKE_SNAPSHOT_LOOKUP',
          replies: [
            {
              type: 'text',
              text: '⚠️ No active employees are available right now.\n\nReply *1* to upload a CV or *0* to close.',
            },
          ],
        };
      }
      return {
        nextState: 'INTAKE_SNAPSHOT_LOOKUP',
        replies: [
          {
            type: 'full_list_image',
            heading: 'All Active Employees',
            candidateIds: activeCandidates.map((c) => c.candidateId),
          },
          {
            type: 'text',
            text: buildIntakeLookupPromptText({
              prefix: '📋 Here are all active employees. Reply with any *ID* or *Name* to receive their Profile Snapshot.',
            }),
          },
        ],
      };
    }

    // Try ID lookup first (e.g., 101, EMP-101, 101, 102).
    const requestedIds = extractCandidateIds(clean, { allowBareNumbers: true });
    if (requestedIds.length > 0) {
      const map = new Map(activeCandidates.map((c) => [String(c.candidateId).toUpperCase(), c]));
      const found = requestedIds.map((id) => map.get(id)).filter(Boolean);
      if (found.length === 0) {
        return {
          nextState: 'INTAKE_SNAPSHOT_LOOKUP',
          replies: [
            {
              type: 'text',
              text: `⚠️ No active employee found for *${requestedIds.join(', ')}*.\n\nTry another *Name*, *ID*, or reply *list* (or *0* to close).`,
            },
          ],
        };
      }
      return {
        nextState: 'INTAKE_SNAPSHOT_LOOKUP',
        replies: buildSnapshotReplies(found),
      };
    }

    // Name search (case-insensitive substring match).
    const query = clean.toLowerCase();
    if (query.length < 2) {
      return {
        nextState: 'INTAKE_SNAPSHOT_LOOKUP',
        replies: [{ type: 'text', text: buildIntakeLookupPromptText() }],
      };
    }
    const nameMatches = activeCandidates.filter((c) =>
      String(c.name || '').toLowerCase().includes(query),
    );
    if (nameMatches.length === 0) {
      return {
        nextState: 'INTAKE_SNAPSHOT_LOOKUP',
        replies: [
          {
            type: 'text',
            text: `⚠️ No active employee found matching *"${clean.slice(0, 60)}"*.\n\nTry another *Name*, *ID*, or reply *list* (or *0* to close).`,
          },
        ],
      };
    }
    if (nameMatches.length === 1) {
      return {
        nextState: 'INTAKE_SNAPSHOT_LOOKUP',
        replies: buildSnapshotReplies(nameMatches),
      };
    }

    const matchLines = nameMatches
      .slice(0, 10)
      .map((c) => `• *${c.candidateId}* — ${c.name} _(${(c.modules || []).slice(0, 3).join(', ') || c.platform || 'Specialist'})_`);
    return {
      nextState: 'INTAKE_SNAPSHOT_LOOKUP',
      replies: [
        {
          type: 'text',
          text: [
            `🔎 Found *${nameMatches.length}* matching employees:`,
            ...matchLines,
            '',
            '_Reply with the *ID* (e.g. *' + String(nameMatches[0].candidateId).replace(/^EMP-/i, '') + '*) to get the Profile Snapshot, or *0* to close._',
          ].join('\n'),
        },
      ],
    };
  }

  return {
    nextState: 'INTAKE_MENU',
    replies: [{ type: 'text', text: buildIntakeMenuText() }],
  };
}
