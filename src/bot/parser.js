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

const NOISE_WORDS = new Set([
  'servicenow',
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
 * Parses either structured ("Modules: ITSM, IRM\nExperience: 5-7\nRole: Specialist")
 * or freeform ("ITSM, Now Assist, 5+ yrs, specialist") requirement text.
 */
export function parseRequirementInput(input) {
  const raw = normalizeText(input);
  if (!raw || raw.length < 2) {
    return null;
  }

  let modulesRaw = '';
  let expRaw = raw;
  let role = '';

  const lines = String(input)
    .split(/[\n|]+/)
    .map((l) => l.trim())
    .filter(Boolean);

  let foundStructured = false;
  for (const line of lines) {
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
    // Strip the matched experience fragment before tokenizing modules.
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

      // Remove standalone role words and generic noise words only when safe
      // (preserve multi-word module names like "Now Assist").
      if (NOISE_WORDS.has(lower)) {
        continue;
      }

      const cleanedToken = stripEdgeNoiseWords(token.replace(/\s+/g, ' ').trim());
      if (cleanedToken.length >= 2) {
        modules.push(cleanedToken);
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

  if (uniqueModules.length === 0 && experienceMin === null && !role) {
    return null;
  }

  return {
    raw: raw.slice(0, 500),
    modules: uniqueModules,
    experienceMin,
    experienceMax,
    role: role.slice(0, 120),
  };
}

/**
 * Extracts explicit employee IDs (e.g. "1 EMP-101, EMP-103") from a reply.
 */
export function extractCandidateIds(text) {
  const matches = String(text ?? '').toUpperCase().match(/\bEMP-[A-Z0-9]{2,12}\b/g);
  return matches ? [...new Set(matches)] : [];
}
