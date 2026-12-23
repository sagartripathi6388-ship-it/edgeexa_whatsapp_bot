import { Resvg } from '@resvg/resvg-js';

const MAX_ROWS = 25;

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
 * Generates an anonymized PNG snapshot table image of active employees:
 * Employee ID | Specialty | Modules | Experience | Certifications | Location
 *
 * Uses SVG -> PNG via @resvg/resvg-js (lightweight, zero Chromium/Puppeteer).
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

  const width = 1360;
  const padX = 32;
  const headerHeight = 96;
  const colHeaderHeight = 46;
  const rowHeight = 58;
  const footerHeight = 48;
  const rowsAreaHeight = Math.max(1, shown.length) * rowHeight;
  const height = headerHeight + colHeaderHeight + rowsAreaHeight + footerHeight + 22;

  const colX = {
    id: padX + 14,
    specialty: padX + 145,
    modules: padX + 355,
    exp: padX + 675,
    certs: padX + 820,
    location: padX + 1110,
  };

  const rowNodes =
    shown.length === 0
      ? `<text x="${width / 2}" y="${headerHeight + colHeaderHeight + 36}" text-anchor="middle" fill="#93a3ad" font-size="18" font-family="DejaVu Sans, Arial, sans-serif">No active employees matched.</text>`
      : shown
          .map((c, idx) => {
            const y = headerHeight + colHeaderHeight + idx * rowHeight;
            const bg = idx % 2 === 0 ? '#111b21' : '#16232b';
            const id = escapeXml(truncateText(c.candidateId || '—', 13));
            const specialty = escapeXml(
              truncateText(c.title || c.roleLabel || 'Specialist', 22),
            );
            const modules = escapeXml(truncateText((c.modules || []).join(', ') || '—', 32));
            const exp = escapeXml(
              truncateText(
                c.serviceNowExperience || `${c.experienceYearsMin ?? 0}+ Years`,
                14,
              ),
            );
            const certs = escapeXml(
              truncateText((c.certifications || []).join(', ') || '—', 30),
            );
            const location = escapeXml(truncateText(c.location || 'Remote', 18));
            const textY = y + 35;

            return `
      <rect x="${padX}" y="${y}" width="${width - padX * 2}" height="${rowHeight}" fill="${bg}" />
      <line x1="${padX}" y1="${y + rowHeight}" x2="${width - padX}" y2="${y + rowHeight}" stroke="#23333c" stroke-width="1" />
      <text x="${colX.id}" y="${textY}" fill="#39d8b2" font-size="16" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">${id}</text>
      <text x="${colX.specialty}" y="${textY}" fill="#e9edef" font-size="15" font-family="DejaVu Sans, Arial, sans-serif">${specialty}</text>
      <text x="${colX.modules}" y="${textY}" fill="#cfd8dc" font-size="15" font-family="DejaVu Sans, Arial, sans-serif">${modules}</text>
      <text x="${colX.exp}" y="${textY}" fill="#f0be4c" font-size="15" font-weight="600" font-family="DejaVu Sans, Arial, sans-serif">${exp}</text>
      <text x="${colX.certs}" y="${textY}" fill="#b7c6ce" font-size="14" font-family="DejaVu Sans, Arial, sans-serif">${certs}</text>
      <text x="${colX.location}" y="${textY}" fill="#9dd5f0" font-size="14" font-family="DejaVu Sans, Arial, sans-serif">${location}</text>`;
          })
          .join('\n');

  const safeHeading = escapeXml(truncateText(heading, 64));
  const subtitle = escapeXml(
    `${list.length} active professional${list.length === 1 ? '' : 's'} — reply with Employee ID(s) like EMP-101 or EMP-101, EMP-102 for CV`,
  );
  const footerY = headerHeight + colHeaderHeight + rowsAreaHeight + 30;
  const overflowLine =
    overflowCount > 0
      ? `<text x="${padX + 14}" y="${footerY}" fill="#93a3ad" font-size="14" font-family="DejaVu Sans, Arial, sans-serif">+ ${overflowCount} more profile(s). Use Specific Need to narrow results.</text>`
      : `<text x="${padX + 14}" y="${footerY}" fill="#93a3ad" font-size="14" font-family="DejaVu Sans, Arial, sans-serif">EdgeExa • Anonymized Bench Snapshot (reply with Employee ID(s) for full CV &amp; details)</text>`;

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="#0b141a" />
  <rect x="${padX}" y="20" width="8" height="54" rx="4" fill="#00a884" />
  <text x="${padX + 22}" y="46" fill="#e9edef" font-size="27" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">${safeHeading}</text>
  <text x="${padX + 22}" y="72" fill="#93a3ad" font-size="15" font-family="DejaVu Sans, Arial, sans-serif">${subtitle}</text>

  <rect x="${padX}" y="${headerHeight}" width="${width - padX * 2}" height="${colHeaderHeight}" rx="6" fill="#0d3b32" />
  <text x="${colX.id}" y="${headerHeight + 29}" fill="#ffffff" font-size="13" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">EMPLOYEE ID</text>
  <text x="${colX.specialty}" y="${headerHeight + 29}" fill="#ffffff" font-size="13" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">SPECIALTY</text>
  <text x="${colX.modules}" y="${headerHeight + 29}" fill="#ffffff" font-size="13" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">MODULES</text>
  <text x="${colX.exp}" y="${headerHeight + 29}" fill="#ffffff" font-size="13" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">EXPERIENCE</text>
  <text x="${colX.certs}" y="${headerHeight + 29}" fill="#ffffff" font-size="13" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">CERTIFICATIONS</text>
  <text x="${colX.location}" y="${headerHeight + 29}" fill="#ffffff" font-size="13" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">LOCATION</text>

  ${rowNodes}
  ${overflowLine}
</svg>`;

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: { loadSystemFonts: true },
  });
  return resvg.render().asPng();
}
