const CERT_ALIAS_MAP = {
  itam: ['cis-sam', 'cis-ham', 'sam', 'ham', 'itam'],
  cmdb: ['cmdb', 'csdm', 'discovery'],
  csdm: ['csdm', 'cmdb', 'discovery'],
  sam: ['cis-sam', 'sam'],
  ham: ['cis-ham', 'ham'],
  discovery: ['discovery', 'df'],
  df: ['df', 'discovery'],
};

function matchesExperience(candidateYears, reqMin, reqMax) {
  if (typeof candidateYears !== 'number' || Number.isNaN(candidateYears)) {
    return false;
  }
  if (reqMin !== null && reqMin !== undefined && candidateYears < reqMin) {
    return false;
  }
  if (reqMax !== null && reqMax !== undefined && candidateYears > reqMax) {
    return false;
  }
  return true;
}

function getCertSearchTerms(moduleNorm) {
  return CERT_ALIAS_MAP[moduleNorm] || [moduleNorm];
}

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

function hasRoleAffinity(candidate, roleLower) {
  if (!roleLower) return false;
  const haystack = [
    candidate.roleLabel || '',
    candidate.title || '',
    ...(Array.isArray(candidate.roleTags) ? candidate.roleTags : []),
  ]
    .join(' ')
    .toLowerCase();

  if (haystack.includes(roleLower)) {
    return true;
  }

  // Fallback for modified role phrases like "senior developer": match the core role keyword.
  const coreTokens = roleLower
    .split(/\s+/)
    .map((t) => t.replace(/[^a-z0-9-]/g, ''))
    .filter((t) => t.length >= 3 && !ROLE_MODIFIERS.has(t));
  if (coreTokens.length === 0) {
    return false;
  }
  return coreTokens.every((token) => new RegExp(`\\b${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(haystack));
}

/**
 * Matches and ranks active candidates against a parsed requirement.
 * Returns { exactMatches, relatedMatches, matches } where `matches` prefers exact
 * primary-module matches and falls back to certification-based related matches.
 */
export function matchCandidates(candidates, requirement, { limit = 5 } = {}) {
  const activeCandidates = (Array.isArray(candidates) ? candidates : []).filter(
    (c) => c && c.active !== false,
  );

  const reqModules = (requirement?.modules || []).map((m) => m.trim().toLowerCase()).filter(Boolean);
  const reqPlatforms = (requirement?.platform || '')
    .split(/\s*[&,]\s*/)
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const reqMin = requirement?.experienceMin ?? null;
  const reqMax = requirement?.experienceMax ?? null;
  const roleLower = (requirement?.role || '').trim().toLowerCase();

  const exactPool = [];
  const partialPool = [];
  const certPool = [];

  for (const candidate of activeCandidates) {
    if (reqPlatforms.length > 0) {
      const candPlatform = (candidate.platformNormalized || candidate.platform || 'servicenow')
        .trim()
        .toLowerCase();
      if (!reqPlatforms.some((rp) => candPlatform === rp || candPlatform.includes(rp))) {
        continue;
      }
    }
    if (!matchesExperience(candidate.experienceYearsMin, reqMin, reqMax)) {
      continue;
    }

    const candModules = (
      Array.isArray(candidate.modulesNormalized) && candidate.modulesNormalized.length > 0
        ? candidate.modulesNormalized
        : (candidate.modules || []).map((m) => String(m).toLowerCase())
    ).map((m) => String(m).trim().toLowerCase());

    const candCerts = (candidate.certifications || []).join(' ').toLowerCase();
    const roleMatches = hasRoleAffinity(candidate, roleLower);
    const roleBonus = roleMatches ? 0.5 : 0;

    if (reqModules.length === 0) {
      // When the user specified only a role (no module), enforce it as a hard filter
      // so e.g. "ServiceNow Developer" never returns unrelated non-developer specialists.
      if (roleLower && !roleMatches) {
        continue;
      }
      exactPool.push({
        candidate,
        matchType: 'EXACT',
        matchedModules: [],
        matchedCertTerms: [],
        score: 1 + roleBonus,
      });
      continue;
    }

    const matchedPrimary = reqModules.filter((reqMod) =>
      candModules.some((cm) => cm === reqMod || cm.includes(reqMod) || reqMod.includes(cm)),
    );

    if (matchedPrimary.length === reqModules.length) {
      exactPool.push({
        candidate,
        matchType: 'EXACT',
        matchedModules: matchedPrimary,
        matchedCertTerms: [],
        score: matchedPrimary.length * 10 + roleBonus,
      });
      continue;
    }

    const matchedCertTerms = reqModules
      .filter((reqMod) => !matchedPrimary.includes(reqMod))
      .filter((reqMod) => getCertSearchTerms(reqMod).some((term) => candCerts.includes(term)));

    if (matchedPrimary.length > 0) {
      partialPool.push({
        candidate,
        matchType: 'PARTIAL',
        matchedModules: matchedPrimary,
        matchedCertTerms,
        score: matchedPrimary.length * 5 + matchedCertTerms.length * 2 + roleBonus,
      });
    } else if (matchedCertTerms.length > 0) {
      certPool.push({
        candidate,
        matchType: 'RELATED_CERT',
        matchedModules: [],
        matchedCertTerms,
        score: matchedCertTerms.length * 2 + roleBonus,
      });
    }
  }

  const sortByScoreThenExp = (a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.candidate.experienceYearsMin || 0) - (a.candidate.experienceYearsMin || 0);
  };

  exactPool.sort(sortByScoreThenExp);
  partialPool.sort(sortByScoreThenExp);
  certPool.sort(sortByScoreThenExp);

  // If exact matches exist, return exact + partial; otherwise include cert-related matches too.
  const combined =
    exactPool.length > 0
      ? [...exactPool, ...partialPool]
      : partialPool.length > 0
        ? [...partialPool, ...certPool]
        : certPool;

  return combined.slice(0, limit);
}
