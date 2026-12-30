/**
 * Pure DM access gating & multi-group selection helpers (zero DB / socket I/O).
 */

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
 * - Global dmEnabled === true -> allow in DM.
 * - Otherwise -> query_gate (do NOT show menu or profiles).
 */
export function resolveDmAccess({ dmEnabled = false, dmAccessDoc = null, matchingGroups = [] } = {}) {
  const groups = Array.isArray(matchingGroups) ? matchingGroups : [];
  if (dmAccessDoc?.status === 'BLOCKED') {
    return { mode: 'blocked' };
  }
  if (dmAccessDoc?.status === 'APPROVED' && dmAccessDoc.showAllCandidates === false) {
    return { mode: 'approved', dmAccessDoc };
  }
  if (groups.length === 1) {
    return { mode: 'group_scoped', groupConfig: groups[0] };
  }
  if (groups.length >= 2) {
    return { mode: 'group_select', groups };
  }
  if (dmAccessDoc?.status === 'APPROVED') {
    return { mode: 'approved', dmAccessDoc };
  }
  if (dmEnabled) {
    return { mode: 'open' };
  }
  return {
    mode: 'query_gate',
    alreadyPending: dmAccessDoc?.status === 'PENDING',
  };
}

export function buildDmAccessQueryPromptReply({ alreadyPending = false } = {}) {
  if (alreadyPending) {
    return {
      type: 'text',
      text: "ℹ️ Thank you — we've already received your request and shared it with our team. You'll be able to access profiles here as soon as it's approved.",
    };
  }
  return {
    type: 'text',
    text: [
      '👋 Welcome to *EdgeExa*! Direct message access is enabled on approval.',
      '',
      'Please share your requirement or query below — our team will review it and enable your access shortly.',
    ].join('\n'),
  };
}

export function buildDmBlockedReply() {
  return {
    type: 'text',
    text: "🙏 Direct message access isn't available for this number right now. Please contact our team if you need assistance.",
  };
}

export function buildDmQuerySubmittedReply() {
  return {
    type: 'text',
    text: "✅ Thank you! I've shared your query with our team. Once your access is approved, you can message me anytime to explore available profiles.",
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
