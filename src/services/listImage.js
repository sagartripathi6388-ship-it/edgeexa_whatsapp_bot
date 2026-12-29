import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

export const SNAPSHOT_PAGE_SIZE = 6;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Evenly distributes `totalCount` profiles across the fewest pages of at most
 * `maxPageSize` (6). Larger chunks come first (e.g. 9 -> [5, 4], 10 -> [5, 5], 20 -> [5, 5, 5, 5]).
 */
export function computeSnapshotPageInfo(totalCount, page = 0, maxPageSize = SNAPSHOT_PAGE_SIZE) {
  const safeTotal = Math.max(0, Number(totalCount) || 0);
  const safeMax = Math.max(1, Math.min(Number(maxPageSize) || SNAPSHOT_PAGE_SIZE, SNAPSHOT_PAGE_SIZE));
  const totalPages = Math.max(1, Math.ceil(safeTotal / safeMax));
  const safePage = Math.max(0, Math.min(Number(page) || 0, totalPages - 1));
  const baseSize = Math.floor(safeTotal / totalPages);
  const remainder = safeTotal % totalPages;
  const pageCount = (p) => baseSize + (p < remainder ? 1 : 0);
  const startIdx = safePage * baseSize + Math.min(safePage, remainder);
  const count = pageCount(safePage);
  const endIdx = Math.min(safeTotal, startIdx + count);
  return {
    totalCount: safeTotal,
    page: safePage,
    pageSize: safeMax,
    count,
    totalPages,
    startIdx,
    endIdx,
    rangeStart: safeTotal > 0 ? startIdx + 1 : 0,
    rangeEnd: endIdx,
    prevCount: safePage > 0 ? pageCount(safePage - 1) : 0,
    nextCount: safePage + 1 < totalPages ? pageCount(safePage + 1) : 0,
  };
}
const LOGO_PATH = path.resolve(__dirname, '..', 'assets', 'edgeexa-logo.png');

// Modern Slate table chrome with pure black text and EdgeExa yellow accents
const BRAND = {
  accentYellow: '#FFE320',
  slateDark: '#1E293B',
  textBlack: '#000000',
  white: '#FFFFFF',
  rowAlt: '#F8FAFC',
  border: '#E2E8F0',
  borderOuter: '#CBD5E1',
};

let cachedLogoDataUri = null;
export function getLogoDataUri() {
  if (cachedLogoDataUri !== null) return cachedLogoDataUri;
  try {
    const buf = fs.readFileSync(LOGO_PATH);
    cachedLogoDataUri = `data:image/png;base64,${buf.toString('base64')}`;
  } catch {
    cachedLogoDataUri = '';
  }
  return cachedLogoDataUri;
}

export function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function truncateText(value, maxLen) {
  const clean = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function wrapTextLines(value, maxChars, maxLines = 2) {
  const clean = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!clean) return ['—'];
  const unlimited = !Number.isFinite(maxLines);
  const words = clean.split(' ');
  const lines = [];
  let current = '';

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current) {
      lines.push(current);
      if (!unlimited && lines.length === maxLines - 1) {
        lines.push(truncateText(words.slice(i).join(' '), maxChars));
        return lines;
      }
      current = word;
    } else if (unlimited && word.length > maxChars) {
      let rest = word;
      while (rest.length > maxChars) {
        lines.push(rest.slice(0, maxChars));
        rest = rest.slice(maxChars);
      }
      current = rest;
    } else {
      lines.push(truncateText(word, maxChars));
      if (!unlimited && lines.length >= maxLines) return lines;
    }
  }
  if (current) lines.push(current);
  return unlimited ? lines : lines.slice(0, maxLines);
}

/**
 * Generates a large, wide (2200px) EdgeExa-branded PNG bench snapshot table
 * (max 6 professionals per page) with full wrapped modules, extra-large
 * high-legibility fonts, Modern Slate chrome, yellow Profile ID pills, and crisp
 * pure black body text.
 *
 * Never includes salary ranges or group names.
 */
export function renderCandidateListPng(
  candidates,
  { heading = 'Available Professionals', page = 0, pageSize = SNAPSHOT_PAGE_SIZE } = {},
) {
  const list = (Array.isArray(candidates) ? candidates : []).filter((c) => c && c.active !== false);
  const pageInfo = computeSnapshotPageInfo(list.length, page, pageSize);
  const { page: safePage, totalPages, startIdx, endIdx, rangeStart, rangeEnd } = pageInfo;
  const shown = list.slice(startIdx, endIdx);

  const width = 2200;
  const padX = 44;
  const tableWidth = width - padX * 2;
  const topStripeH = 12;
  const headerHeight = 280;
  const colHeaderHeight = 110;
  const isSpacious = shown.length <= 6;
  const footerHeight = 124;
  const bottomPad = 42;

  const idBadgeW = 400;
  const colX = {
    id: padX + 28,
    main: padX + 28 + idBadgeW + 46,
    expCenter: width - padX - 210,
  };

  const tableTop = topStripeH + headerHeight;
  const rowsTop = tableTop + colHeaderHeight;
  const font = 'DejaVu Sans, Liberation Sans, Arial, sans-serif';

  const idSize = isSpacious ? 64 : 54;
  const nameSize = isSpacious ? 78 : 64;
  const expSize = isSpacious ? 54 : 46;
  const specSize = isSpacious ? 60 : 50;
  const modSize = isSpacious ? 50 : 44;
  const modLineStep = isSpacious ? 62 : 54;
  const modMaxChars = isSpacious ? 42 : 50;
  const certSize = isSpacious ? 48 : 40;
  const locSize = isSpacious ? 44 : 38;
  const certLineStep = isSpacious ? 58 : 50;
  const certMaxChars = isSpacious ? 50 : 60;

  let cursorY = rowsTop;
  const rowNodesList = [];

  if (shown.length === 0) {
    const emptyH = 260;
    rowNodesList.push(
      `<rect x="${padX}" y="${rowsTop}" width="${tableWidth}" height="${emptyH}" fill="${BRAND.white}" stroke="${BRAND.borderOuter}" stroke-width="2" />
       <text x="${width / 2}" y="${rowsTop + Math.round(emptyH / 2) + 18}" text-anchor="middle" fill="${BRAND.textBlack}" font-size="50" font-weight="600" font-family="${font}">No active profiles available right now.</text>`,
    );
    cursorY = rowsTop + emptyH;
  } else {
    for (let idx = 0; idx < shown.length; idx += 1) {
      const c = shown[idx];
      const y = cursorY;
      const bg = idx % 2 === 0 ? BRAND.white : BRAND.rowAlt;
      const id = escapeXml(truncateText(c.candidateId || '—', 11));
      const rawName = String(c.name || '').trim();
      const rawSpecialty = String(c.title || c.roleLabel || 'Specialist').trim();
      const nameText = escapeXml(truncateText(rawName || rawSpecialty, 24));
      const specialtyText = escapeXml(truncateText(rawSpecialty, 34));
      const exp = escapeXml(
        truncateText(c.serviceNowExperience || `${c.experienceYearsMin ?? 0}+ Years`, 14),
      );
      const moduleLines = wrapTextLines((c.modules || []).join(', ') || '—', modMaxChars, Infinity);
      const certLines = wrapTextLines((c.certifications || []).join(', ') || '—', certMaxChars, 2);
      const location = escapeXml(truncateText(c.location || 'Remote', 30));

      const badgeY = y + (isSpacious ? 38 : 30);
      const badgeH = isSpacious ? 122 : 104;
      const expBadgeW = Math.min(440, Math.max(330, exp.length * 35 + 80));
      const expBadgeX = width - padX - 28 - expBadgeW;
      const line1Y = badgeY + (isSpacious ? 84 : 71);
      const line2Y = y + (isSpacious ? 232 : 196);
      const modStartY = y + (isSpacious ? 308 : 260);
      const certStartY = modStartY + (moduleLines.length - 1) * modLineStep + (isSpacious ? 70 : 60);
      const locY = certStartY + (certLines.length - 1) * certLineStep + (isSpacious ? 64 : 56);
      const rowHeight = locY - y + (isSpacious ? 38 : 32);

      const modulesSvg = moduleLines
        .map((line, lineIdx) => {
          const ly = modStartY + lineIdx * modLineStep;
          const label = lineIdx === 0 ? '<tspan font-weight="700">Modules: </tspan>' : '';
          return `<text x="${colX.main}" y="${ly}" fill="${BRAND.textBlack}" font-size="${modSize}" font-weight="500" font-family="${font}">${label}${escapeXml(line)}</text>`;
        })
        .join('\n      ');

      const certSvg = certLines
        .map((line, lineIdx) => {
          const ly = certStartY + lineIdx * certLineStep;
          const label = lineIdx === 0 ? '<tspan font-weight="700">Certs: </tspan>' : '';
          return `<text x="${colX.main}" y="${ly}" fill="${BRAND.textBlack}" font-size="${certSize}" font-weight="500" font-family="${font}">${label}${escapeXml(line)}</text>`;
        })
        .join('\n      ');

      rowNodesList.push(`
      <rect x="${padX}" y="${y}" width="${tableWidth}" height="${rowHeight}" fill="${bg}" />
      <line x1="${padX}" y1="${y + rowHeight}" x2="${width - padX}" y2="${y + rowHeight}" stroke="${BRAND.border}" stroke-width="2.5" />
      <rect x="${colX.id}" y="${badgeY}" width="${idBadgeW}" height="${badgeH}" rx="18" fill="${BRAND.accentYellow}" />
      <text x="${colX.id + idBadgeW / 2}" y="${line1Y}" text-anchor="middle" fill="${BRAND.textBlack}" font-size="${idSize}" font-weight="700" font-family="${font}">${id}</text>
      <text x="${colX.main}" y="${line1Y}" fill="${BRAND.textBlack}" font-size="${nameSize}" font-weight="700" font-family="${font}">${nameText}</text>
      <rect x="${expBadgeX}" y="${badgeY}" width="${expBadgeW}" height="${badgeH}" rx="18" fill="${BRAND.slateDark}" />
      <text x="${expBadgeX + expBadgeW / 2}" y="${line1Y}" text-anchor="middle" fill="${BRAND.white}" font-size="${expSize}" font-weight="700" font-family="${font}">${exp}</text>
      <text x="${colX.main}" y="${line2Y}" fill="${BRAND.textBlack}" font-size="${specSize}" font-weight="600" font-family="${font}">${specialtyText}</text>
      ${modulesSvg}
      ${certSvg}
      <text x="${colX.main}" y="${locY}" fill="${BRAND.textBlack}" font-size="${locSize}" font-weight="500" font-family="${font}"><tspan font-weight="700">Loc: </tspan>${location}</text>`);

      cursorY += rowHeight;
    }
  }

  const rowsAreaHeight = cursorY - rowsTop;
  const height = topStripeH + headerHeight + colHeaderHeight + rowsAreaHeight + footerHeight + bottomPad;
  const rowNodes = rowNodesList.join('\n');

  const logoUri = getLogoDataUri();
  const logoNode = logoUri
    ? `<image href="${logoUri}" x="${padX + 6}" y="${topStripeH + 28}" width="218" height="210" preserveAspectRatio="xMidYMid meet" />`
    : `<circle cx="${padX + 115}" cy="${topStripeH + 134}" r="84" fill="none" stroke="${BRAND.accentYellow}" stroke-width="14" />
       <text x="${padX + 115}" y="${topStripeH + 150}" text-anchor="middle" fill="${BRAND.textBlack}" font-size="40" font-weight="700" font-family="${font}">EX</text>`;

  const safeHeading = escapeXml(truncateText(heading, 46));
  const singleId = String(shown[0]?.candidateId || 'EMP-101').replace(/^EMP-/i, '');
  const idExample =
    list.length === 1 ? `Reply ${singleId}` : 'Reply 101 or 101, 102';
  const subtitle = escapeXml(
    totalPages > 1
      ? `Showing ${rangeStart}–${rangeEnd} of ${list.length} active professionals (Page ${safePage + 1}/${totalPages})  •  Reply 101 or 101, 102`
      : `${list.length} active professional${list.length === 1 ? '' : 's'}  •  ${idExample} for Profile Snapshot`,
  );
  const footerTop = rowsTop + rowsAreaHeight;
  const footerText =
    totalPages > 1
      ? `Page ${safePage + 1} of ${totalPages}  •  EdgeExa  •  Swiftly. Rightly.  •  Bench Snapshot`
      : 'EdgeExa  •  Swiftly. Rightly.  •  Bench Snapshot';

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="${BRAND.white}" />
  <rect width="${width}" height="${topStripeH}" fill="${BRAND.slateDark}" />

  ${logoNode}
  <rect x="${padX + 250}" y="${topStripeH + 48}" width="11" height="170" rx="5.5" fill="${BRAND.accentYellow}" />
  <text x="${padX + 294}" y="${topStripeH + 128}" fill="${BRAND.textBlack}" font-size="78" font-weight="700" font-family="${font}">${safeHeading}</text>
  <text x="${padX + 294}" y="${topStripeH + 200}" fill="${BRAND.textBlack}" font-size="45" font-weight="500" font-family="${font}">${subtitle}</text>

  <rect x="${padX}" y="${tableTop}" width="${tableWidth}" height="${colHeaderHeight}" rx="14" fill="${BRAND.slateDark}" />
  <rect x="${padX}" y="${tableTop + colHeaderHeight - 7}" width="${tableWidth}" height="7" fill="${BRAND.accentYellow}" />
  <text x="${colX.id + idBadgeW / 2}" y="${tableTop + 67}" text-anchor="middle" fill="${BRAND.white}" font-size="36" font-weight="700" letter-spacing="1.6" font-family="${font}">PROFILE ID</text>
  <text x="${colX.main}" y="${tableTop + 67}" fill="${BRAND.white}" font-size="36" font-weight="700" letter-spacing="1.6" font-family="${font}">NAME  /  ROLE  /  MODULES  /  CERTS &amp; LOC</text>
  <text x="${colX.expCenter}" y="${tableTop + 67}" text-anchor="middle" fill="${BRAND.white}" font-size="36" font-weight="700" letter-spacing="1.6" font-family="${font}">EXP.</text>

  <rect x="${padX}" y="${rowsTop}" width="${tableWidth}" height="${rowsAreaHeight}" fill="none" stroke="${BRAND.borderOuter}" stroke-width="2.5" />
  ${rowNodes}

  <rect x="${padX}" y="${footerTop + 22}" width="${tableWidth}" height="${footerHeight - 26}" rx="14" fill="${BRAND.rowAlt}" stroke="${BRAND.border}" stroke-width="2.5" />
  <text x="${width / 2}" y="${footerTop + 84}" text-anchor="middle" fill="${BRAND.textBlack}" font-size="38" font-weight="600" font-family="${font}">${escapeXml(footerText)}</text>
</svg>`;

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: { loadSystemFonts: true },
  });
  return resvg.render().asPng();
}
