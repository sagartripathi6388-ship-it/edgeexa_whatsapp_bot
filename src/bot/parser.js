const GREETING_WORDS = new Set([
  'hi',
  'hello',
  'hey',
  'helo',
  'hola',
  'namaste',
  'start',
  'menu',
  'restart',
  'reset',
  '0',
]);

const KNOWN_ROLE_KEYWORDS = [
  'developer',
  'architect',
  'consultant',
  'specialist',
  'admin',
  'administrator',
  'engineer',
  'lead',
  'analyst',
  'implementation',
];

const KNOWN_PLATFORMS = [
  { label: 'ServiceNow', pattern: /\bservice\s*now\b/i },
  { label: 'Ivanti', pattern: /\bivant[iy]\b/i },
];

const ROLE_MODIFIERS = new Set([
  'senior',
  'sr',
  'junior',
  'jr',
  'principal',
  'staff',
  'chief',
  'associate',
  'mid',
  'mid-level',
  'technical',
  'functional',
]);

export function extractPlatforms(text) {
  const clean = normalizeText(text);
  if (!clean) return [];
  const found = [];
  for (const p of KNOWN_PLATFORMS) {
    if (p.pattern.test(clean) && !found.includes(p.label)) {
      found.push(p.label);
    }
  }
  return found;
}

export function extractPlatform(text) {
  return extractPlatforms(text).join(' & ');
}

/**
 * Parses session-warning commands without colliding with menu numbers 1/2/3:
 * - Strips WhatsApp formatting (*bold*, _italic_, ~strike~, quotes, trailing punctuation)
 * - "extend 5", "extend for 5 min", "5 min", "5m", "keep open", "restore session" -> { action: 'extend', minutes: 5 }
 * - "extend 10", "restore this session for 10 minutes", "10 min" -> { action: 'extend', minutes: 10 }
 * - Bare "5"–"30" (minutes) accepted only when allowBareMinutes=true (after 1-min expiry warning; 1–4 stay reserved for menu numbers)
 * - Bare "continue", "keep going", "stay" accepted only when allowBareExtendWords=true (after 1-min expiry warning)
 * - "close", "end", "stop", "exit" -> { action: 'close' }
 */
export function parseExtendCommand(
  text,
  { allowBareMinutes = false, allowBareZeroClose = false, allowBareExtendWords = false } = {},
) {
  const clean = normalizeText(text)
    .toLowerCase()
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ')
    .replace(/[*_~`"']/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?,]+$/, '')
    .replace(/^(?:(?:ok|okay|yes|yeah|yep|sure|hi|hey|please|plz|pls)[\s,]+){1,2}/, '')
    .replace(/[\s,]+(?:please|plz|pls|thanks|thank you|ty|now)$/, '')
    .trim();
  if (!clean) return null;

  if (
    (allowBareZeroClose && clean === '0') ||
    /^(?:close|close now|end|end session|abort|abort session|cancel session|stop|exit|bye)$/.test(clean)
  ) {
    return { action: 'close' };
  }

  if (allowBareMinutes && /^\d{1,2}$/.test(clean)) {
    const mins = Number(clean);
    if (mins >= 5 && mins <= 30) {
      return { action: 'extend', minutes: mins };
    }
    if (mins >= 31) {
      return { action: 'invalid_extend', minutes: mins };
    }
    return null;
  }

  const withKeyword = clean.match(
    /^(?:extend|restore|keep|add|more)(?:\s+(?:this|the|it|my|session|open|for|by|to)){0,4}\s+(\d{1,4})\s*(?:min|mins|mint|mints|minute|minutes|m)?$/,
  );
  if (withKeyword) {
    const mins = Number(withKeyword[1]);
    if (mins >= 5 && mins <= 30) {
      return { action: 'extend', minutes: mins };
    }
    return { action: 'invalid_extend', minutes: mins };
  }

  const unitOnly = clean.match(/^(\d{1,4})\s*(?:min|mins|mint|mints|minute|minutes|m)$/);
  if (unitOnly) {
    const mins = Number(unitOnly[1]);
    if (mins >= 5 && mins <= 30) {
      return { action: 'extend', minutes: mins };
    }
    return { action: 'invalid_extend', minutes: mins };
  }

  if (/^(?:extend|keep open|restore|restore session)$/.test(clean)) {
    return { action: 'extend', minutes: 5 };
  }
  if (allowBareExtendWords && /^(?:continue|keep going|stay)$/.test(clean)) {
    return { action: 'extend', minutes: 5 };
  }
  return null;
}

const NOISE_WORDS = new Set([
  'servicenow',
  'ivanti',
  'ivanty',
  'module',
  'modules',
  'experience',
  'exp',
  'year',
  'years',
  'yr',
  'yrs',
  'role',
  'required',
  'require',
  'need',
  'want',
  'looking',
  'for',
  'with',
  'and',
  'or',
  'in',
  'i',
  'a',
  'an',
  'the',
]);

function stripEdgeNoiseWords(token) {
  const words = token.split(/\s+/).filter(Boolean);
  let start = 0;
  let end = words.length;
  while (start < end && NOISE_WORDS.has(words[start].toLowerCase())) start += 1;
  while (end > start && NOISE_WORDS.has(words[end - 1].toLowerCase())) end -= 1;
  return words.slice(start, end).join(' ');
}

export function normalizeText(text) {
  return String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
    .trim()
    .replace(/\s+/g, ' ');
}

export function isGreetingOrReset(text) {
  const clean = normalizeText(text).toLowerCase().replace(/[!.,?]+$/g, '');
  return GREETING_WORDS.has(clean);
}

const BUILTIN_MODULE_ALIASES = [
  'ITOM Visibility',
  'ITOM Health',
  'Service Mapping',
  'Event Management',
  'Flow Designer',
  'IntegrationHub',
  'Integration Hub',
  'Virtual Agent',
  'Performance Analytics',
  'App Engine',
  'Now Assist',
  'Discovery',
  'SecOps',
  'AIOps',
  'ITOM',
  'ITSM',
  'ITAM',
  'ITBM',
  'CMDB',
  'CSDM',
  'HRSD',
  'SPM',
  'IRM',
  'GRC',
  'SAM',
  'HAM',
  'CSM',
  'SLM',
  'UEM',
  'Neurons',
  'ISM',
];

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sortedUniqueLower(items) {
  return [
    ...new Set(
      (Array.isArray(items) ? items : [])
        .map((item) => normalizeText(item).toLowerCase())
        .filter(Boolean),
    ),
  ].sort((a, b) => b.length - a.length);
}

/**
 * Checks whether the incoming message contains any configured wake-up word/phrase
 * as a standalone word boundary match (case-insensitive).
 */
export function matchesWakeWord(text, wakeWords = ['edgeexa', 'edgexa']) {
  const clean = normalizeText(text);
  if (!clean) return false;
  for (const word of sortedUniqueLower(wakeWords)) {
    const regex = new RegExp(`\\b${escapeRegex(word)}\\b`, 'i');
    if (regex.test(clean)) {
      return true;
    }
  }
  return false;
}

/**
 * Removes an optional greeting + wake-up phrase (e.g. "hi edgeexa, ...") so
 * single-line queries like "hi edgexa i need itsm 5+ years" parse cleanly.
 */
export function stripWakePhrase(text, wakeWords = ['edgeexa', 'edgexa']) {
  let result = normalizeText(text);
  for (const word of sortedUniqueLower(wakeWords)) {
    const leadingGreetingAndWake = new RegExp(
      `^(?:(?:hi|hello|hey|helo|hola|namaste)[\\s,!.:;-]+)?${escapeRegex(word)}[\\s,!.:;-]*`,
      'i',
    );
    if (leadingGreetingAndWake.test(result)) {
      return normalizeText(result.replace(leadingGreetingAndWake, ' '));
    }
    const inlineWake = new RegExp(`\\b${escapeRegex(word)}\\b[\\s,!.:;-]*`, 'i');
    if (inlineWake.test(result)) {
      result = normalizeText(result.replace(inlineWake, ' '));
    }
  }
  return result;
}

function extractKnownModules(text, knownModules = []) {
  const catalog = new Map();
  for (const mod of [...BUILTIN_MODULE_ALIASES, ...(Array.isArray(knownModules) ? knownModules : [])]) {
    const clean = normalizeText(mod);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!catalog.has(key)) {
      catalog.set(key, clean);
    }
  }

  const ordered = [...catalog.entries()].sort((a, b) => b[0].length - a[0].length);
  let remaining = text;
  const matches = [];
  for (const [norm, label] of ordered) {
    const regex = new RegExp(`\\b${escapeRegex(norm)}\\b`, 'i');
    const hit = regex.exec(remaining);
    if (hit) {
      matches.push({ index: hit.index, label });
      // Blank out matched span with equal-length spaces so indices stay aligned
      // and shorter substrings inside multi-word modules never double-match.
      remaining =
        remaining.slice(0, hit.index) +
        ' '.repeat(hit[0].length) +
        remaining.slice(hit.index + hit[0].length);
    }
  }
  return matches.sort((a, b) => a.index - b.index).map((m) => m.label);
}

function extractRolePhrase(text) {
  const words = normalizeText(text).split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i += 1) {
    const cleanWord = words[i].toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (!KNOWN_ROLE_KEYWORDS.includes(cleanWord)) continue;
    let start = i;
    while (start > 0) {
      const prevClean = words[start - 1].toLowerCase().replace(/[^a-z0-9-]/g, '');
      if (ROLE_MODIFIERS.has(prevClean) || KNOWN_ROLE_KEYWORDS.includes(prevClean)) {
        start -= 1;
      } else {
        break;
      }
    }
    return {
      role: words.slice(start, i + 1).join(' '),
      remainder: [...words.slice(0, start), ...words.slice(i + 1)].join(' '),
    };
  }
  return { role: '', remainder: text };
}

function isConversationalQuestion(raw) {
  const clean = normalizeText(raw).toLowerCase();
  if (!clean) return false;
  if (
    /^(?:ok|okay|k|kk|yes|yeah|yep|yup|no|nope|nah|hmm+|hm+|sure|done|wait|checking|cool|great|nice|fine|good|thanks|thank you|ty|thx|call me|busy|later|one min|one sec|hold on|lol|haha+)$/.test(
      clean,
    )
  ) {
    return true;
  }
  if (
    /\b(?:how\s+(?:much|many|are|is|do|did|can|could|should)|who\s+|why\s+|when\s+|where\s+|did\s+you|can\s+you|could\s+you|please\s+test|pls\s+test|pls\s+do|please\s+do|have\s+you|are\s+you|is\s+it|is\s+this|you\s+asked|not\s+appropriate|don'?t\s+involve)\b/.test(
      clean,
    )
  ) {
    return true;
  }
  return clean.endsWith('?') && clean.split(/\s+/).length >= 3;
}

function splitTokens(raw) {
  return String(raw ?? '')
    .split(/[,;/|&+]+|\band\b/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

function parseExperience(text) {
  const raw = String(text ?? '');

  // Range: "5-7 years", "5 to 7 yrs", "5 - 7"
  const rangeMatch = raw.match(/\b(\d{1,2})\s*(?:-|–|to)\s*(\d{1,2})\s*(?:years?|yrs?)?\b/i);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]);
    const b = Number(rangeMatch[2]);
    const min = Math.min(a, b);
    const max = Math.max(a, b);
    if (min <= 40 && max <= 40) {
      return { experienceMin: min, experienceMax: max, matchedText: rangeMatch[0] };
    }
  }

  // Open-ended: "5+ years", "5+ yrs", "5+"
  const plusMatch = raw.match(/\b(\d{1,2})\s*\+\s*(?:years?|yrs?)?\b/i);
  if (plusMatch) {
    const min = Number(plusMatch[1]);
    if (min <= 40) {
      return { experienceMin: min, experienceMax: null, matchedText: plusMatch[0] };
    }
  }

  // Single number explicitly tied to years/exp: "6 years", "exp 5"
  const singleMatch =
    raw.match(/\b(\d{1,2})\s*(?:years?|yrs?)\b/i) ||
    raw.match(/\b(?:exp|experience)\s*[:=-]?\s*(\d{1,2})\b/i);
  if (singleMatch) {
    const min = Number(singleMatch[1]);
    if (min <= 40) {
      return { experienceMin: min, experienceMax: null, matchedText: singleMatch[0] };
    }
  }

  return { experienceMin: null, experienceMax: null, matchedText: '' };
}

/**
 * Parses structured ("Modules: ITSM, IRM\nExperience: 5-7\nRole: Specialist"),
 * comma-separated ("ITSM, Now Assist, 5+ yrs"), or natural single-line queries
 * ("i need employee details for itsm 5+ years experence").
 *
 * When `knownOnly` is true (used for one-shot wake-word detection), returns a
 * requirement only if a known module or explicit experience filter was found.
 */
export function parseRequirementInput(input, { knownModules = [], knownOnly = false } = {}) {
  const raw = normalizeText(input);
  if (!raw || raw.length < 2) {
    return null;
  }

  let modulesRaw = '';
  let expRaw = raw;
  let role = '';
  let platform = extractPlatform(raw);

  const lines = String(input)
    .split(/[\n|]+/)
    .map((l) => l.trim())
    .filter(Boolean);

  let foundStructured = false;
  for (const line of lines) {
    const platMatch = line.match(/^platform\s*[:=-]\s*(.+)$/i);
    if (platMatch) {
      platform = extractPlatform(platMatch[1]) || platMatch[1].trim();
      foundStructured = true;
      continue;
    }
    const modMatch = line.match(/^modules?\s*[:=-]\s*(.+)$/i);
    if (modMatch) {
      modulesRaw = modMatch[1].trim();
      foundStructured = true;
      continue;
    }
    const expMatch = line.match(/^(?:experience|exp)\s*[:=-]\s*(.+)$/i);
    if (expMatch) {
      expRaw = expMatch[1].trim();
      foundStructured = true;
      continue;
    }
    const roleMatch = line.match(/^role\s*[:=-]\s*(.+)$/i);
    if (roleMatch) {
      role = roleMatch[1].trim();
      foundStructured = true;
    }
  }

  const { experienceMin, experienceMax, matchedText } = parseExperience(expRaw);

  let modules = [];
  if (modulesRaw) {
    modules = splitTokens(modulesRaw);
  } else if (!foundStructured) {
    const matchedKnown = extractKnownModules(raw, knownModules);
    if (!foundStructured && isConversationalQuestion(raw)) {
      return null;
    }
    if (matchedKnown.length > 0) {
      modules = matchedKnown;
      if (!role) {
        role = extractRolePhrase(raw).role;
      }
    } else if (knownOnly) {
      if (experienceMin === null && !platform) {
        return null;
      }
      role = extractRolePhrase(raw).role;
    } else {
      // Strip the matched experience fragment before tokenizing unknown/custom modules.
      let remainder = raw;
      if (matchedText) {
        remainder = remainder.replace(matchedText, ' ');
      }

      for (const token of splitTokens(remainder)) {
        const lower = token.toLowerCase();
        if (NOISE_WORDS.has(lower)) {
          continue;
        }

        const roleSplit = extractRolePhrase(token);
        if (!role && roleSplit.role) {
          role = roleSplit.role;
          const leftover = stripEdgeNoiseWords(roleSplit.remainder.replace(/\s+/g, ' ').trim());
          if (leftover.length >= 2) {
            modules.push(leftover);
          }
          continue;
        }

        const cleanedToken = stripEdgeNoiseWords(token.replace(/\s+/g, ' ').trim());
        if (cleanedToken.length >= 2) {
          modules.push(cleanedToken);
        }
      }
    }
  }

  const uniqueModules = [];
  const seen = new Set();
  for (const mod of modules) {
    const norm = mod.toLowerCase();
    if (!seen.has(norm) && !NOISE_WORDS.has(norm)) {
      seen.add(norm);
      uniqueModules.push(mod);
    }
  }

  if (uniqueModules.length === 0 && experienceMin === null && !role && !platform) {
    return null;
  }

  return {
    raw: raw.slice(0, 500),
    platform: platform.slice(0, 60),
    modules: uniqueModules,
    experienceMin,
    experienceMax,
    role: role.slice(0, 120),
  };
}

/**
 * Extracts explicit employee IDs (e.g. "EMP-101", "emp 103", "EMP103", "EMP–103")
 * and normalizes them to "EMP-<CODE>". Requires at least one digit to avoid
 * false positives like "emp is".
 */
export function extractCandidateIds(text, { allowBareNumbers = false } = {}) {
  const clean = normalizeText(text);
  const upper = clean.toUpperCase();
  const ids = [];
  const seen = new Set();

  const explicitPattern = /\bEMP(?:[\s\-–—](?=[A-Z0-9]*\d)([A-Z0-9]{2,12})|(\d{2,6}))\b/g;
  for (const match of upper.matchAll(explicitPattern)) {
    const suffix = match[1] || match[2];
    if (!suffix) continue;
    const normalized = `EMP-${suffix}`;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      ids.push(normalized);
    }
  }

  if (ids.length === 0) {
    const contextualPattern = /\b(?:EMPLOYEE|PROFILE|CANDIDATE)\s*(?:ID|NO|NUMBER|#)?\s*[:#-]?\s*(\d{2,6})\b/g;
    for (const match of upper.matchAll(contextualPattern)) {
      const normalized = `EMP-${match[1]}`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        ids.push(normalized);
      }
    }
  }

  if (
    ids.length === 0 &&
    allowBareNumbers &&
    /^\d{3,6}(?:(?:\s*[,;/&]\s*|\s+and\s+|\s+)\d{3,6})*$/i.test(clean)
  ) {
    for (const numMatch of clean.matchAll(/\d{3,6}/g)) {
      const rawNum = numMatch[0];
      // Avoid interpreting a bare calendar year (e.g. "2026") as an employee ID.
      if (/^(?:19|20)\d{2}$/.test(rawNum)) continue;
      const normalized = `EMP-${rawNum}`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        ids.push(normalized);
      }
    }
  }
  return ids;
}

/**
 * Strips leading/inline "@<digits>" mention tags belonging to the bot (preserving emails).
 */
export function stripMentionIds(text, botNumericIds = []) {
  let result = normalizeText(text);
  if (!result) return '';
  const ids = [...new Set((Array.isArray(botNumericIds) ? botNumericIds : []).map((id) => String(id).replace(/\D/g, '')).filter(Boolean))];
  for (const digits of ids) {
    const regex = new RegExp(`(?:^|\\s)@${digits}\\b[,:;-]*`, 'g');
    result = result.replace(regex, ' ');
  }
  return normalizeText(result);
}

/**
 * Extracts the first valid email address from freeform text (rejecting control chars).
 */
export function extractEmail(text) {
  const all = extractEmails(text);
  return all[0] || null;
}

/**
 * Extracts all unique valid email addresses from freeform text (max 10).
 */
export function extractEmails(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) return [];
  const matches = raw.match(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g) || [];
  const unique = [];
  const seen = new Set();
  for (const m of matches) {
    const email = m.trim().toLowerCase();
    if (!email || email.length > 160 || seen.has(email)) continue;
    seen.add(email);
    unique.push(email);
    if (unique.length >= 10) break;
  }
  return unique;
}

function isValidSlotPart(part) {
  const clean = String(part ?? '').trim();
  if (clean.length >= 4) return true;
  return /^\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.?|p\.m\.?)$/i.test(clean);
}

function looksLikeCompleteSlot(part) {
  const clean = String(part ?? '').trim();
  if (!isValidSlotPart(clean)) return false;
  return /(?<![a-z])(?:am|pm|a\.m\.?|p\.m\.?|morning|afternoon|evening|night|noon|ist|utc|gmt|est|pst|cst|mst|cet|edt|cdt|mdt|pdt|bst|gst|sgt|aest)(?![a-z])|\d{1,2}:\d{2}/i.test(
    clean,
  );
}

function splitSecondarySlotSeparators(chunk, depth = 0) {
  const trimmed = chunk.trim();
  if (!trimmed || depth > 3) return trimmed ? [trimmed] : [];

  // Ellipsis / multi-dot separators (e.g. "Today EST 8 AM .. tomorrow IST 10 AM")
  const ellipsisParts = trimmed
    .split(/\s*(?:\.{2,}|…)\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (ellipsisParts.length >= 2 && ellipsisParts.every(looksLikeCompleteSlot)) {
    return ellipsisParts.flatMap((p) => splitSecondarySlotSeparators(p, depth + 1));
  }

  // Non-date slash separators (preserves numeric dates like "29/12/2026" where both sides are digits)
  const slashParts = trimmed
    .split(/\s+\/\s+|(?<!\d)\/|\/(?!\d)/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (slashParts.length >= 2 && slashParts.every(looksLikeCompleteSlot)) {
    return slashParts.flatMap((p) => splitSecondarySlotSeparators(p, depth + 1));
  }

  // Comma-separated complete slots, or paired date+time chunks like "25 Dec, 10 AM, 26 Dec, 2 PM"
  if (trimmed.includes(',')) {
    const commaParts = trimmed
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    if (commaParts.length >= 2 && commaParts.every(looksLikeCompleteSlot)) {
      return commaParts.flatMap((p) => splitSecondarySlotSeparators(p, depth + 1));
    }
    if (commaParts.length >= 4 && commaParts.length % 2 === 0) {
      const paired = [];
      for (let i = 0; i < commaParts.length; i += 2) {
        paired.push(`${commaParts[i]}, ${commaParts[i + 1]}`);
      }
      if (paired.every(looksLikeCompleteSlot)) {
        return paired;
      }
    }
  }

  // Single sentence period between complete slots (avoids splitting after "a.m." / "p.m.")
  const periodParts = trimmed
    .split(/(?<![ap])(?<![ap]\.m)\.\s+/i)
    .map((p) => p.trim())
    .filter(Boolean);
  if (periodParts.length >= 2 && periodParts.every(looksLikeCompleteSlot)) {
    return periodParts.flatMap((p) => splitSecondarySlotSeparators(p, depth + 1));
  }

  return [trimmed];
}

/**
 * Splits a user's interview slot message into distinct slot strings.
 * Avoids splitting on commas inside a single date/time (e.g. "24 Dec, 11 AM - 1 PM")
 * or slashes inside numeric dates (e.g. "29/12/2026"), while handling newlines,
 * semicolons, pipes, "or"/"&"/"and", numbered markers, ellipses ("..", "..."),
 * non-date slashes, sentence periods, and comma-separated complete slots.
 */
export function parseInterviewSlots(text) {
  const normalized = String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
    .replace(/\r/g, '')
    .trim();
  if (!normalized) return [];

  // Split on newlines, semicolons, pipes, "or", "&", "and", or inline numbered markers ("1.", "2)").
  const primaryParts = normalized
    .replace(/(?:^|\s)[1-9][.)]\s+/g, '\n')
    .split(/\n+|;+|\|+|\s+(?:or|&|and)\s+/i)
    .map((p) => p.trim())
    .filter(Boolean);

  const rawParts = primaryParts.flatMap((part) => splitSecondarySlotSeparators(part));

  const slots = [];
  const seen = new Set();
  for (const part of rawParts) {
    const clean = part
      .replace(/^[\s\-–—•*.,]+/, '')
      .replace(/(?:\s*(?:\.{2,}|…)|[\s,])+$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!isValidSlotPart(clean)) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    slots.push(clean.slice(0, 120));
    if (slots.length >= 6) break;
  }
  return slots;
}
