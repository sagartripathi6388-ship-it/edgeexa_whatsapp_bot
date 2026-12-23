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

function hasRoleAffinity(candidate, roleLower) {
  if (!roleLower) return false;
  const haystack = [
    candidate.roleLabel || '',
    candidate.title || '',
    ...(Array.isArray(candidate.roleTags) ? candidate.roleTags : []),
  ]
    .join(' ')
    .toLowerCase();

  return haystack.includes(roleLower);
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
  const reqPlatform = (requirement?.platform || '').trim().toLowerCase();
  const reqMin = requirement?.experienceMin ?? null;
  const reqMax = requirement?.experienceMax ?? null;
  const roleLower = (requirement?.role || '').trim().toLowerCase();

  const exactPool = [];
  const partialPool = [];
  const certPool = [];

  for (const candidate of activeCandidates) {
    if (reqPlatform) {
      const candPlatform = (candidate.platformNormalized || candidate.platform || 'servicenow')
        .trim()
        .toLowerCase();
      if (candPlatform !== reqPlatform && !candPlatform.includes(reqPlatform)) {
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
    const roleBonus = hasRoleAffinity(candidate, roleLower) ? 0.5 : 0;

    if (reqModules.length === 0) {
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
