import { Candidate } from '../models/Candidate.js';

const NAME_TITLE_PREFIX_RE = /^(?:mr|mrs|ms|miss|dr|prof|er)\.?\s+/i;

export function normalizeCandidateName(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(NAME_TITLE_PREFIX_RE, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeModuleSet(modules) {
  const out = new Set();
  for (const mod of Array.isArray(modules) ? modules : []) {
    const clean = String(mod || '').trim().toLowerCase();
    if (clean) out.add(clean);
  }
  return out;
}

export function formatDuplicateMessage(duplicate, { forWhatsApp = false } = {}) {
  const id = duplicate?.candidateId || 'Existing ID';
  const name = duplicate?.name ? ` — ${duplicate.name}` : '';
  if (forWhatsApp) {
    return `⚠️ This is a duplicate record (*${id}${name}*). Please add it or update it manually via the Admin Panel.`;
  }
  return `This is a duplicate record (${id}${name}). Please add it or update it manually via the Admin Panel.`;
}

/**
 * Pure 2-layer duplicate matcher against an existing candidate list:
 * 1) Exact SHA-256 `cvFileHash` match (`FILE_HASH`)
 * 2) Normalized name + platform + (overlapping module OR experience within ±1 yr) (`DATA_MATCH`)
 */
export function matchDuplicateInList(existingCandidates, input = {}, { excludeId = null } = {}) {
  const list = Array.isArray(existingCandidates) ? existingCandidates : [];
  const fileHash = String(input.cvFileHash || '').trim().toLowerCase();
  const excludeStr = excludeId ? String(excludeId) : '';

  if (fileHash) {
    for (const c of list) {
      if (!c) continue;
      if (excludeStr && String(c._id || '') === excludeStr) continue;
      if (String(c.cvFileHash || '').trim().toLowerCase() === fileHash) {
        return {
          candidateId: c.candidateId,
          name: c.name,
          active: c.active !== false,
          matchType: 'FILE_HASH',
          reason: 'Exact same CV file already uploaded',
        };
      }
    }
  }

  const targetName = normalizeCandidateName(input.name);
  if (!targetName || targetName.length < 2) {
    return null;
  }

  const targetPlatform = String(input.platform || 'ServiceNow').trim().toLowerCase();
  const targetModules = normalizeModuleSet(input.modules);
  const targetExp = Number(input.experienceYearsMin);
  const hasTargetExp = Number.isFinite(targetExp) && targetExp > 0;

  for (const c of list) {
    if (!c) continue;
    if (excludeStr && String(c._id || '') === excludeStr) continue;
    const candName = normalizeCandidateName(c.name);
    if (!candName || candName !== targetName) continue;

    const candPlatform = String(c.platformNormalized || c.platform || 'ServiceNow')
      .trim()
      .toLowerCase();
    if (targetPlatform && candPlatform && targetPlatform !== candPlatform) continue;

    const candModules = normalizeModuleSet(
      Array.isArray(c.modulesNormalized) && c.modulesNormalized.length > 0
        ? c.modulesNormalized
        : c.modules,
    );
    let sharedModules = 0;
    for (const m of targetModules) {
      if (candModules.has(m)) sharedModules += 1;
    }

    const candExp = Number(c.experienceYearsMin);
    const closeExp =
      hasTargetExp && Number.isFinite(candExp) && Math.abs(candExp - targetExp) <= 1;

    if (sharedModules > 0 || closeExp) {
      return {
        candidateId: c.candidateId,
        name: c.name,
        active: c.active !== false,
        matchType: 'DATA_MATCH',
        reason:
          sharedModules > 0
            ? 'Same name, platform, and overlapping modules'
            : 'Same name, platform, and experience',
      };
    }
  }

  return null;
}

/**
 * Queries MongoDB and checks both Layer 1 (`cvFileHash`) and Layer 2 (employee data match).
 */
export async function findDuplicateCandidate(input = {}, { excludeId = null } = {}) {
  const fileHash = String(input.cvFileHash || '').trim().toLowerCase();
  const targetName = normalizeCandidateName(input.name);

  if (fileHash) {
    const hashQuery = { cvFileHash: fileHash };
    if (excludeId) hashQuery._id = { $ne: excludeId };
    const byHash = await Candidate.findOne(hashQuery)
      .select('_id candidateId name active cvFileHash platform platformNormalized modules modulesNormalized experienceYearsMin')
      .lean();
    if (byHash) {
      return {
        candidateId: byHash.candidateId,
        name: byHash.name,
        active: byHash.active !== false,
        matchType: 'FILE_HASH',
        reason: 'Exact same CV file already uploaded',
      };
    }
  }

  if (!targetName || targetName.length < 2) {
    return null;
  }

  const allCandidates = await Candidate.find(
    excludeId ? { _id: { $ne: excludeId } } : {},
  )
    .select('_id candidateId name active cvFileHash platform platformNormalized modules modulesNormalized experienceYearsMin')
    .lean();

  return matchDuplicateInList(allCandidates, { ...input, cvFileHash: '' }, { excludeId });
}
