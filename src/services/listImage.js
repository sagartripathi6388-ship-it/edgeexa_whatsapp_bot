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
  subtext: '#5C5C5C',
  white: '#FFFFFF',
  rowAlt: '#F7F7F5',
  border: '#DCDCD4',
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
 * Generates a large, high-resolution, EdgeExa-branded PNG bench snapshot table
 * optimized for instant readability inside WhatsApp chat previews (1400px wide).
 *
 * Never includes candidate names, salary ranges, or group names.
 */
export function renderCandidateListPng(candidates, { heading = 'Available Professionals' } = {}) {
  const list = (Array.isArray(candidates) ? candidates : []).filter((c) => c && c.active !== false);
  const shown = list.slice(0, MAX_ROWS);
  const overflowCount = Math.max(0, list.length - shown.length);

  const width = 1400;
  const padX = 36;
  const tableWidth = width - padX * 2;
  const topStripeH = 14;
  const headerHeight = 176;
  const colHeaderHeight = 64;
  const rowHeight = shown.length <= 6 ? 176 : 144;
  const footerHeight = 76;
  const bottomPad = 30;
  const rowsAreaHeight = Math.max(1, shown.length) * rowHeight;
  const height = topStripeH + headerHeight + colHeaderHeight + rowsAreaHeight + footerHeight + bottomPad;

  const colX = {
    id: padX + 26,
    main: padX + 268,
    expCenter: width - padX - 118,
  };

  const tableTop = topStripeH + headerHeight;
  const rowsTop = tableTop + colHeaderHeight;
  const font = 'DejaVu Sans, Liberation Sans, Arial, sans-serif';

  const rowNodes =
    shown.length === 0
      ? `<rect x="${padX}" y="${rowsTop}" width="${tableWidth}" height="${rowHeight}" fill="${BRAND.white}" stroke="${BRAND.border}" stroke-width="2" />
         <text x="${width / 2}" y="${rowsTop + Math.round(rowHeight / 2) + 10}" text-anchor="middle" fill="${BRAND.subtext}" font-size="30" font-weight="600" font-family="${font}">No active profiles available right now.</text>`
      : shown
          .map((c, idx) => {
            const y = rowsTop + idx * rowHeight;
            const bg = idx % 2 === 0 ? BRAND.white : BRAND.rowAlt;
            const id = escapeXml(truncateText(c.candidateId || '—', 11));
            const specialty = escapeXml(truncateText(c.title || c.roleLabel || 'Specialist', 30));
            const exp = escapeXml(
              truncateText(c.serviceNowExperience || `${c.experienceYearsMin ?? 0}+ Years`, 14),
            );
            const modules = escapeXml(truncateText((c.modules || []).join(', ') || '—', 60));
            const certs = escapeXml(truncateText((c.certifications || []).join(', ') || '—', 60));
            const location = escapeXml(truncateText(c.location || 'Remote', 22));

            const isSpacious = shown.length <= 6;
            const badgeY = y + (isSpacious ? 28 : 20);
            const badgeH = isSpacious ? 60 : 52;
            const idBadgeW = 212;
            const expBadgeW = Math.min(248, Math.max(176, exp.length * 18 + 44));
            const expBadgeX = width - padX - 24 - expBadgeW;
            const line1Y = badgeY + (isSpacious ? 41 : 36);
            const line2Y = y + (isSpacious ? 116 : 96);
            const line3Y = y + (isSpacious ? 154 : 128);
            const specSize = isSpacious ? 34 : 29;
            const idSize = isSpacious ? 31 : 27;
            const expSize = isSpacious ? 27 : 24;
            const modSize = isSpacious ? 27 : 23;
            const metaSize = isSpacious ? 23 : 20;

            return `
      <rect x="${padX}" y="${y}" width="${tableWidth}" height="${rowHeight}" fill="${bg}" />
      <line x1="${padX}" y1="${y + rowHeight}" x2="${width - padX}" y2="${y + rowHeight}" stroke="${BRAND.border}" stroke-width="2.5" />
      <rect x="${colX.id}" y="${badgeY}" width="${idBadgeW}" height="${badgeH}" rx="12" fill="${BRAND.yellow}" />
      <text x="${colX.id + idBadgeW / 2}" y="${line1Y}" text-anchor="middle" fill="${BRAND.charcoal}" font-size="${idSize}" font-weight="700" font-family="${font}">${id}</text>
      <text x="${colX.main}" y="${line1Y}" fill="${BRAND.charcoal}" font-size="${specSize}" font-weight="700" font-family="${font}">${specialty}</text>
      <rect x="${expBadgeX}" y="${badgeY}" width="${expBadgeW}" height="${badgeH}" rx="12" fill="${BRAND.charcoal}" />
      <text x="${expBadgeX + expBadgeW / 2}" y="${line1Y}" text-anchor="middle" fill="${BRAND.yellow}" font-size="${expSize}" font-weight="700" font-family="${font}">${exp}</text>
      <text x="${colX.main}" y="${line2Y}" fill="${BRAND.charcoalMuted}" font-size="${modSize}" font-family="${font}"><tspan font-weight="700" fill="${BRAND.charcoal}">Modules: </tspan>${modules}</text>
      <text x="${colX.main}" y="${line3Y}" fill="${BRAND.subtext}" font-size="${metaSize}" font-family="${font}"><tspan font-weight="700" fill="${BRAND.charcoalMuted}">Certs: </tspan>${certs}   •   <tspan font-weight="700" fill="${BRAND.charcoalMuted}">Loc: </tspan>${location}</text>`;
          })
          .join('\n');

  const logoUri = getLogoDataUri();
  const logoNode = logoUri
    ? `<image href="${logoUri}" x="${padX + 4}" y="${topStripeH + 20}" width="138" height="133" preserveAspectRatio="xMidYMid meet" />`
    : `<circle cx="${padX + 73}" cy="${topStripeH + 86}" r="56" fill="none" stroke="${BRAND.yellow}" stroke-width="12" />
       <text x="${padX + 73}" y="${topStripeH + 96}" text-anchor="middle" fill="${BRAND.charcoal}" font-size="24" font-weight="700" font-family="${font}">EX</text>`;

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
  <rect x="0" y="${topStripeH}" width="${width}" height="6" fill="${BRAND.yellow}" />

  ${logoNode}
  <rect x="${padX + 162}" y="${topStripeH + 34}" width="9" height="106" rx="4.5" fill="${BRAND.yellow}" />
  <text x="${padX + 190}" y="${topStripeH + 84}" fill="${BRAND.charcoal}" font-size="47" font-weight="700" font-family="${font}">${safeHeading}</text>
  <text x="${padX + 190}" y="${topStripeH + 128}" fill="${BRAND.charcoalMuted}" font-size="27" font-weight="500" font-family="${font}">${subtitle}</text>

  <rect x="${padX}" y="${tableTop}" width="${tableWidth}" height="${colHeaderHeight}" rx="10" fill="${BRAND.charcoal}" />
  <rect x="${padX}" y="${tableTop + colHeaderHeight - 6}" width="${tableWidth}" height="6" fill="${BRAND.yellow}" />
  <text x="${colX.id + 106}" y="${tableTop + 39}" text-anchor="middle" fill="${BRAND.yellow}" font-size="22" font-weight="700" letter-spacing="1.2" font-family="${font}">PROFILE ID</text>
  <text x="${colX.main}" y="${tableTop + 39}" fill="${BRAND.yellow}" font-size="22" font-weight="700" letter-spacing="1.2" font-family="${font}">SPECIALTY  /  MODULES  /  CERTS &amp; LOCATION</text>
  <text x="${colX.expCenter}" y="${tableTop + 39}" text-anchor="middle" fill="${BRAND.yellow}" font-size="22" font-weight="700" letter-spacing="1.2" font-family="${font}">EXP.</text>

  <rect x="${padX}" y="${rowsTop}" width="${tableWidth}" height="${rowsAreaHeight}" fill="none" stroke="${BRAND.border}" stroke-width="2.5" />
  ${rowNodes}

  <rect x="${padX}" y="${footerTop + 14}" width="${tableWidth}" height="${footerHeight - 18}" rx="10" fill="${BRAND.yellowSoft}" stroke="${BRAND.yellow}" stroke-width="2" />
  <text x="${width / 2}" y="${footerTop + 52}" text-anchor="middle" fill="${BRAND.charcoal}" font-size="23" font-weight="700" font-family="${font}">${escapeXml(footerText)}</text>
</svg>`;

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: { loadSystemFonts: true },
  });
  return resvg.render().asPng();
}
