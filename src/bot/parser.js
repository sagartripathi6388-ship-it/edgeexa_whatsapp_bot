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

export function extractPlatform(text) {
  const clean = normalizeText(text);
  if (!clean) return '';
  for (const p of KNOWN_PLATFORMS) {
    if (p.pattern.test(clean)) return p.label;
  }
  return '';
}

/**
 * Parses session-warning commands without colliding with menu numbers 1/2/3:
 * - "extend 5", "5 min", "5m", "continue", "keep open" -> { action: 'extend', minutes: 5 }
 * - "extend 10", "10 min", "10m", "restore 10" -> { action: 'extend', minutes: 10 }
 * - "close", "end", "stop", "exit" -> { action: 'close' }
 */
export function parseExtendCommand(text) {
  const clean = normalizeText(text).toLowerCase().replace(/[.!?,]+$/g, '');
  if (!clean) return null;
  if (/^(?:close|close now|end|end session|stop|exit|bye)$/.test(clean)) {
    return { action: 'close' };
  }
  const numMatch = clean.match(/^(?:extend|restore|keep(?: open)?|add|more)?\s*(\d{1,2})\s*(?:min|mins|minute|minutes|m)?$/);
  if (numMatch) {
    const mins = Number(numMatch[1]);
    if (mins === 5 || mins === 10) {
      // Only treat bare "5"/"10" as extend if the word "min"/"extend"/"restore" is present OR exact 5/10 min.
      if (/\b(?:extend|restore|keep|add|more|min|mins|minute|minutes|m)\b/.test(clean)) {
        return { action: 'extend', minutes: mins };
      }
    }
  }
  if (/^(?:extend|continue|keep open|keep going|restore|restore session|stay)$/.test(clean)) {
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
    .trim()
    .replace(/\s+/g, ' ');
}

export function isGreetingOrReset(text) {
  const clean = normalizeText(text).toLowerCase().replace(/[!.,?]+$/g, '');
  return GREETING_WORDS.has(clean);
}

const BUILTIN_MODULE_ALIASES = [
  'Now Assist',
  'Discovery',
  'SecOps',
  'ITSM',
  'ITAM',
  'CMDB',
  'CSDM',
  'HRSD',
  'IRM',
  'GRC',
  'SAM',
  'HAM',
  'CSM',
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

function extractKnownRole(text) {
  for (const roleWord of KNOWN_ROLE_KEYWORDS) {
    const regex = new RegExp(`\\b${escapeRegex(roleWord)}\\b`, 'i');
    if (regex.test(text)) {
      return roleWord;
    }
  }
  return '';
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
    if (matchedKnown.length > 0) {
      modules = matchedKnown;
      if (!role) {
        role = extractKnownRole(raw);
      }
    } else if (knownOnly) {
      if (experienceMin === null && !platform) {
        return null;
      }
      role = extractKnownRole(raw);
    } else {
      // Strip the matched experience fragment before tokenizing unknown/custom modules.
      let remainder = raw;
      if (matchedText) {
        remainder = remainder.replace(matchedText, ' ');
      }

      for (const token of splitTokens(remainder)) {
        const lower = token.toLowerCase();
        if (!role && KNOWN_ROLE_KEYWORDS.some((rk) => lower === rk || lower.endsWith(` ${rk}`))) {
          role = token;
          continue;
        }

        if (NOISE_WORDS.has(lower)) {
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
export function extractCandidateIds(text) {
  const upper = String(text ?? '').toUpperCase();
  const pattern = /\bEMP(?:[\s\-–—](?=[A-Z0-9]*\d)([A-Z0-9]{2,12})|(\d{2,6}))\b/g;
  const ids = [];
  const seen = new Set();
  for (const match of upper.matchAll(pattern)) {
    const suffix = match[1] || match[2];
    if (!suffix) continue;
    const normalized = `EMP-${suffix}`;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      ids.push(normalized);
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
  const raw = String(text ?? '');
  if (/[\r\n]/.test(raw) && !raw.includes('@')) return null;
  const match = raw.match(/\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/);
  if (!match) return null;
  const email = match[1].trim().toLowerCase();
  if (email.length > 160) return null;
  return email;
}
