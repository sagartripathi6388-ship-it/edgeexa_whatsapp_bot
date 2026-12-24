import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

const MAX_ROWS = 25;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOGO_PATH = path.resolve(__dirname, '..', 'assets', 'edgeexa-logo.png');

// Brand palette sampled directly from EdgeExa-Logo-Final.webp
const BRAND = {
  yellow: '#FFE320',
  yellowSoft: '#FFF8CC',
  charcoal: '#212121',
  charcoalMuted: '#4A4A4A',
  subtext: '#616161',
  white: '#FFFFFF',
  rowAlt: '#F7F7F5',
  border: '#E2E2DC',
};

let cachedLogoDataUri = null;
function getLogoDataUri() {
  if (cachedLogoDataUri !== null) return cachedLogoDataUri;
  try {
    const buf = fs.readFileSync(LOGO_PATH);
    cachedLogoDataUri = `data:image/png;base64,${buf.toString('base64')}`;
  } catch {
    cachedLogoDataUri = '';
  }
  return cachedLogoDataUri;
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function truncateText(value, maxLen) {
  const clean = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * Generates an anonymized, EdgeExa-branded PNG bench snapshot table optimized
 * for instant readability inside WhatsApp chat preview bubbles.
 *
 * Shows: ID | Specialty | Experience | Modules | Certifications | Location
 * (Never includes candidate names or group names.)
 *
 * @param {Array<object>} candidates
 * @param {object} [options]
 * @param {string} [options.heading]
 * @returns {Buffer}
 */
export function renderCandidateListPng(candidates, { heading = 'Available Professionals' } = {}) {
  const list = (Array.isArray(candidates) ? candidates : []).filter((c) => c && c.active !== false);
  const shown = list.slice(0, MAX_ROWS);
  const overflowCount = Math.max(0, list.length - shown.length);

  const width = 1080;
  const padX = 28;
  const tableWidth = width - padX * 2;
  const topStripeH = 10;
  const headerHeight = 140;
  const colHeaderHeight = 52;
  const rowHeight = shown.length <= 6 ? 136 : 114;
  const footerHeight = 62;
  const bottomPad = 24;
  const rowsAreaHeight = Math.max(1, shown.length) * rowHeight;
  const height = topStripeH + headerHeight + colHeaderHeight + rowsAreaHeight + footerHeight + bottomPad;

  const colX = {
    id: padX + 20,
    main: padX + 210,
    expRight: width - padX - 24,
  };

  const tableTop = topStripeH + headerHeight;
  const rowsTop = tableTop + colHeaderHeight;
  const font = 'DejaVu Sans, Liberation Sans, Arial, sans-serif';

  const rowNodes =
    shown.length === 0
      ? `<rect x="${padX}" y="${rowsTop}" width="${tableWidth}" height="${rowHeight}" fill="${BRAND.white}" stroke="${BRAND.border}" stroke-width="1.5" />
         <text x="${width / 2}" y="${rowsTop + Math.round(rowHeight / 2) + 8}" text-anchor="middle" fill="${BRAND.subtext}" font-size="24" font-weight="600" font-family="${font}">No active profiles available right now.</text>`
      : shown
          .map((c, idx) => {
            const y = rowsTop + idx * rowHeight;
            const bg = idx % 2 === 0 ? BRAND.white : BRAND.rowAlt;
            const id = escapeXml(truncateText(c.candidateId || '—', 11));
            const specialty = escapeXml(truncateText(c.title || c.roleLabel || 'Specialist', 28));
            const exp = escapeXml(
              truncateText(c.serviceNowExperience || `${c.experienceYearsMin ?? 0}+ Years`, 14),
            );
            const modules = escapeXml(truncateText((c.modules || []).join(', ') || '—', 58));
            const certs = escapeXml(truncateText((c.certifications || []).join(', ') || '—', 56));
            const location = escapeXml(truncateText(c.location || 'Remote', 22));

            const badgeY = y + (shown.length <= 6 ? 22 : 16);
            const badgeH = shown.length <= 6 ? 48 : 42;
            const expBadgeW = Math.min(200, Math.max(140, exp.length * 14 + 34));
            const expBadgeX = width - padX - 18 - expBadgeW;
            const line1Y = badgeY + (shown.length <= 6 ? 33 : 29);
            const line2Y = y + (shown.length <= 6 ? 90 : 75);
            const line3Y = y + (shown.length <= 6 ? 120 : 101);
            const specSize = shown.length <= 6 ? 27 : 23;
            const idSize = shown.length <= 6 ? 24 : 21;
            const expSize = shown.length <= 6 ? 21 : 19;
            const modSize = shown.length <= 6 ? 21 : 18;
            const metaSize = shown.length <= 6 ? 18 : 16;

            return `
      <rect x="${padX}" y="${y}" width="${tableWidth}" height="${rowHeight}" fill="${bg}" />
      <line x1="${padX}" y1="${y + rowHeight}" x2="${width - padX}" y2="${y + rowHeight}" stroke="${BRAND.border}" stroke-width="2" />
      <rect x="${colX.id}" y="${badgeY}" width="166" height="${badgeH}" rx="10" fill="${BRAND.yellow}" />
      <text x="${colX.id + 83}" y="${line1Y}" text-anchor="middle" fill="${BRAND.charcoal}" font-size="${idSize}" font-weight="700" font-family="${font}">${id}</text>
      <text x="${colX.main}" y="${line1Y}" fill="${BRAND.charcoal}" font-size="${specSize}" font-weight="700" font-family="${font}">${specialty}</text>
      <rect x="${expBadgeX}" y="${badgeY}" width="${expBadgeW}" height="${badgeH}" rx="10" fill="${BRAND.charcoal}" />
      <text x="${expBadgeX + expBadgeW / 2}" y="${line1Y}" text-anchor="middle" fill="${BRAND.yellow}" font-size="${expSize}" font-weight="700" font-family="${font}">${exp}</text>
      <text x="${colX.main}" y="${line2Y}" fill="${BRAND.charcoalMuted}" font-size="${modSize}" font-family="${font}"><tspan font-weight="700" fill="${BRAND.charcoal}">Modules: </tspan>${modules}</text>
      <text x="${colX.main}" y="${line3Y}" fill="${BRAND.subtext}" font-size="${metaSize}" font-family="${font}"><tspan font-weight="700" fill="${BRAND.charcoalMuted}">Certs: </tspan>${certs}   •   <tspan font-weight="700" fill="${BRAND.charcoalMuted}">Loc: </tspan>${location}</text>`;
          })
          .join('\n');

  const logoUri = getLogoDataUri();
  const logoNode = logoUri
    ? `<image href="${logoUri}" x="${padX + 4}" y="${topStripeH + 18}" width="108" height="104" preserveAspectRatio="xMidYMid meet" />`
    : `<circle cx="${padX + 58}" cy="${topStripeH + 70}" r="44" fill="none" stroke="${BRAND.yellow}" stroke-width="10" />
       <text x="${padX + 58}" y="${topStripeH + 78}" text-anchor="middle" fill="${BRAND.charcoal}" font-size="18" font-weight="700" font-family="${font}">EX</text>`;

  const safeHeading = escapeXml(truncateText(heading, 46));
  const subtitle = escapeXml(
    `${list.length} active professional${list.length === 1 ? '' : 's'}  •  Reply 101 or 101, 102 for Profile Snapshot`,
  );
  const footerTop = rowsTop + rowsAreaHeight;
  const footerText =
    overflowCount > 0
      ? `+ ${overflowCount} more profile(s) available • Reply 2 for Specific Requirement to narrow results`
      : 'EdgeExa  •  Swiftly. Rightly.  •  Anonymized Bench Snapshot';

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="${BRAND.white}" />
  <rect width="${width}" height="${topStripeH}" fill="${BRAND.charcoal}" />
  <rect x="0" y="${topStripeH}" width="${width}" height="4" fill="${BRAND.yellow}" />

  ${logoNode}
  <rect x="${padX + 128}" y="${topStripeH + 28}" width="7" height="82" rx="3.5" fill="${BRAND.yellow}" />
  <text x="${padX + 150}" y="${topStripeH + 66}" fill="${BRAND.charcoal}" font-size="36" font-weight="700" font-family="${font}">${safeHeading}</text>
  <text x="${padX + 150}" y="${topStripeH + 102}" fill="${BRAND.charcoalMuted}" font-size="21" font-weight="500" font-family="${font}">${subtitle}</text>

  <rect x="${padX}" y="${tableTop}" width="${tableWidth}" height="${colHeaderHeight}" rx="8" fill="${BRAND.charcoal}" />
  <rect x="${padX}" y="${tableTop + colHeaderHeight - 5}" width="${tableWidth}" height="5" fill="${BRAND.yellow}" />
  <text x="${colX.id + 83}" y="${tableTop + 32}" text-anchor="middle" fill="${BRAND.yellow}" font-size="18" font-weight="700" letter-spacing="1" font-family="${font}">PROFILE ID</text>
  <text x="${colX.main}" y="${tableTop + 32}" fill="${BRAND.yellow}" font-size="18" font-weight="700" letter-spacing="1" font-family="${font}">SPECIALTY  /  MODULES  /  CERTS &amp; LOCATION</text>
  <text x="${width - padX - 90}" y="${tableTop + 32}" text-anchor="middle" fill="${BRAND.yellow}" font-size="18" font-weight="700" letter-spacing="1" font-family="${font}">EXP.</text>

  <rect x="${padX}" y="${rowsTop}" width="${tableWidth}" height="${rowsAreaHeight}" fill="none" stroke="${BRAND.border}" stroke-width="2" />
  ${rowNodes}

  <rect x="${padX}" y="${footerTop + 10}" width="${tableWidth}" height="${footerHeight - 14}" rx="8" fill="${BRAND.yellowSoft}" stroke="${BRAND.yellow}" stroke-width="1.5" />
  <text x="${width / 2}" y="${footerTop + 41}" text-anchor="middle" fill="${BRAND.charcoal}" font-size="18" font-weight="700" font-family="${font}">${escapeXml(footerText)}</text>
</svg>`;

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: { loadSystemFonts: true },
  });
  return resvg.render().asPng();
}
