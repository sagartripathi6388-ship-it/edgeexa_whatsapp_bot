/**
 * Pure Market CV masking projection (zero DB / socket I/O).
 * Enforces fail-closed PII stripping across WhatsApp text, PNG snapshots,
 * branded Masked PDFs, and outbound email content.
 */

export const DEFAULT_MASK_POLICY = Object.freeze({
  nameMode: 'FIRST_INITIAL',
  hideContactInfo: true,
  hideLocation: false,
  hideWorkShift: false,
  hideClientLocation: true,
  hideSalaryRange: true,
  hideOriginalFilename: true,
});

const HONORIFICS = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'prof', 'er', 'shri', 'smt']);

const COMMON_NON_SURNAME_WORDS = new Set([
  'admin',
  'lead',
  'senior',
  'junior',
  'cloud',
  'data',
  'team',
  'user',
  'service',
  'platform',
  'system',
  'core',
  'global',
  'india',
  'remote',
  'north',
  'south',
  'east',
  'west',
  'tech',
  'dev',
  'ops',
  'now',
  'flow',
  'work',
  'help',
  'desk',
]);

function resolvePolicy(policy) {
  const src = policy && typeof policy === 'object' ? policy : {};
  const validMode = ['FIRST_INITIAL', 'FIRST_ONLY', 'ID_ONLY'].includes(src.nameMode)
    ? src.nameMode
    : DEFAULT_MASK_POLICY.nameMode;
  return {
    nameMode: validMode,
    hideContactInfo:
      typeof src.hideContactInfo === 'boolean'
        ? src.hideContactInfo
        : DEFAULT_MASK_POLICY.hideContactInfo,
    hideLocation:
      typeof src.hideLocation === 'boolean' ? src.hideLocation : DEFAULT_MASK_POLICY.hideLocation,
    hideWorkShift:
      typeof src.hideWorkShift === 'boolean' ? src.hideWorkShift : DEFAULT_MASK_POLICY.hideWorkShift,
    hideClientLocation:
      typeof src.hideClientLocation === 'boolean'
        ? src.hideClientLocation
        : DEFAULT_MASK_POLICY.hideClientLocation,
    hideSalaryRange:
      typeof src.hideSalaryRange === 'boolean'
        ? src.hideSalaryRange
        : DEFAULT_MASK_POLICY.hideSalaryRange,
    hideOriginalFilename:
      typeof src.hideOriginalFilename === 'boolean'
        ? src.hideOriginalFilename
        : DEFAULT_MASK_POLICY.hideOriginalFilename,
  };
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractNameTokens(fullName) {
  const cleaned = String(fullName || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return { raw: '', parts: [], first: '', last: '' };
  const rawParts = cleaned
    .split(' ')
    .map((p) => p.replace(/^[,.;:]+|[,.;:]+$/g, '').trim())
    .filter(Boolean);
  const parts =
    rawParts.length > 1 && HONORIFICS.has(rawParts[0].toLowerCase()) ? rawParts.slice(1) : rawParts;
  const first = parts[0] || '';
  const last = parts.length > 1 ? parts[parts.length - 1] : '';
  return { raw: cleaned, parts, first, last };
}

/**
 * Formats a candidate name safely according to the Market CV masking policy.
 */
export function maskDisplayName(fullName, candidateId = 'Profile', nameMode = 'FIRST_INITIAL') {
  const safeId = String(candidateId || 'Profile').trim().toUpperCase();
  if (nameMode === 'ID_ONLY') return safeId;

  const { first, last } = extractNameTokens(fullName);
  if (!first) return safeId;
  if (nameMode === 'FIRST_ONLY' || !last) return first;

  const lastInitial = last.charAt(0).toUpperCase();
  return `${first} ${lastInitial}.`;
}

/**
 * Strips emails, phone numbers, LinkedIn/GitHub/portfolio URLs, and candidate
 * full/last name leaks from free-text fields.
 */
export function scrubMarketText(
  text,
  rawFullName = '',
  maskedName = '',
  { hideContactInfo = true } = {},
) {
  let out = String(text ?? '').trim();
  if (!out) return '';

  if (hideContactInfo) {
    out = out
      .replace(/https?:\/\/(?:www\.)?(?:linkedin|github|gitlab|behance|dribbble)\.com\/[^\s,;)]+/gi, '[link removed]')
      .replace(/\b(?:www\.)?(?:linkedin|github|gitlab)\.com\/[^\s,;)]+/gi, '[link removed]')
      .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email removed]')
      .replace(/(?:\+?\d[\d\s\-()]{7,}\d)/g, (match) => {
        const digits = match.replace(/\D/g, '');
        // Avoid stripping short year ranges like "2019 - 2024" (8 digits).
        if (digits.length === 8 && /^\s*(?:19|20)\d{2}\s*[-–—]\s*(?:19|20)\d{2}\s*$/.test(match)) {
          return match;
        }
        return digits.length >= 9 ? '[phone removed]' : match;
      });
  }

  const { raw, last } = extractNameTokens(rawFullName);
  const replacement = String(maskedName || 'Candidate').trim();
  if (raw && raw.length >= 3 && raw.toLowerCase() !== replacement.toLowerCase()) {
    const fullRe = new RegExp(`\\b${escapeRegExp(raw)}\\b`, 'gi');
    out = out.replace(fullRe, replacement);
  }
  if (
    last &&
    last.length >= 3 &&
    !COMMON_NON_SURNAME_WORDS.has(last.toLowerCase()) &&
    last.toLowerCase() !== replacement.toLowerCase()
  ) {
    const lastRe = new RegExp(`\\b${escapeRegExp(last)}\\b`, 'gi');
    out = out.replace(lastRe, '[redacted]');
  }

  return out.replace(/[ \t]{2,}/g, ' ').trim();
}

export function getSafeMaskedFilename(candidate, policy = DEFAULT_MASK_POLICY, fallbackExt = '.pdf') {
  const cfg = resolvePolicy(policy);
  const safeId = String(candidate?.candidateId || 'PROFILE')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '');
  const ext = fallbackExt.startsWith('.') ? fallbackExt.toLowerCase() : `.${fallbackExt.toLowerCase()}`;
  if (!cfg.hideOriginalFilename) {
    const raw = String(candidate?.maskedCvPdfFilename || '').trim();
    if (raw && (raw.toLowerCase().endsWith('.pdf') || raw.toLowerCase().endsWith('.docx'))) {
      return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
    }
  }
  return `${safeId}-EdgeExa-Profile${ext}`;
}

/**
 * Returns a strict Market-safe copy of a candidate object.
 * - Never mutates the original candidate.
 * - Always removes internal contact fields (`contactPhone`, `contactEmail`, `linkedinUrl`).
 * - Always clears manual `cvImageUrl` so raw screenshot uploads cannot leak PII pixels.
 * - Never falls back to raw `cvPdfUrl`; exposes ONLY `maskedCvPdfUrl` when explicitly uploaded.
 */
export function maskCandidateForMarket(candidate, policy = DEFAULT_MASK_POLICY) {
  const c = candidate && typeof candidate === 'object' ? candidate : {};
  const cfg = resolvePolicy(policy);
  const maskedName = maskDisplayName(c.name, c.candidateId, cfg.nameMode);
  const scrubOpts = { hideContactInfo: cfg.hideContactInfo };

  const rawKeyProject = c.keyProject && typeof c.keyProject === 'object' ? c.keyProject : {};
  const maskedKeyProject = {
    clientLocation: cfg.hideClientLocation ? '' : String(rawKeyProject.clientLocation || '').trim(),
    industry: String(rawKeyProject.industry || '').trim(),
    products: Array.isArray(rawKeyProject.products) ? [...rawKeyProject.products] : [],
    implementations: scrubMarketText(rawKeyProject.implementations, c.name, maskedName, scrubOpts),
    domainExpertise: scrubMarketText(rawKeyProject.domainExpertise, c.name, maskedName, scrubOpts),
  };

  const maskedOutcomes = Array.isArray(c.businessOutcomes)
    ? c.businessOutcomes
        .filter((b) => b && b.module && b.description)
        .map((b) => ({
          module: String(b.module).trim(),
          description: scrubMarketText(b.description, c.name, maskedName, scrubOpts),
        }))
    : [];

  const hasCustomMaskedFile = Boolean(c.maskedCvPdfUrl && String(c.maskedCvPdfUrl).trim());
  const customExt = String(c.maskedCvPdfFilename || c.maskedCvPdfUrl || '').toLowerCase().endsWith('.docx')
    ? '.docx'
    : '.pdf';

  return {
    ...c,
    name: maskedName,
    location: cfg.hideLocation ? 'Available on request' : String(c.location || '').trim(),
    workShift: cfg.hideWorkShift ? 'Flexible' : String(c.workShift || '').trim(),
    salaryRange: cfg.hideSalaryRange ? '' : String(c.salaryRange || '').trim(),
    // Strictly internal fields — always removed from Market projections.
    contactPhone: '',
    contactEmail: '',
    linkedinUrl: '',
    summary: scrubMarketText(c.summary, c.name, maskedName, scrubOpts),
    keyProject: maskedKeyProject,
    businessOutcomes: maskedOutcomes,
    // Fail-closed media rules: never expose raw uploaded snapshot image or raw original CV file.
    cvImageUrl: null,
    cvImagePublicId: null,
    cvPdfUrl: hasCustomMaskedFile ? String(c.maskedCvPdfUrl).trim() : null,
    cvPdfPublicId: hasCustomMaskedFile ? c.maskedCvPdfPublicId || null : null,
    cvPdfFilename: hasCustomMaskedFile
      ? getSafeMaskedFilename(c, cfg, customExt)
      : getSafeMaskedFilename(c, cfg, '.pdf'),
    cvMimeType: hasCustomMaskedFile ? c.maskedCvMimeType || null : 'application/pdf',
    hasCustomMaskedCv: hasCustomMaskedFile,
    _isMasked: true,
  };
}
