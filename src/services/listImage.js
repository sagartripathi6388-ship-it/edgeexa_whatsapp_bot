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
 * Generates an anonymized PNG summary table image of active employees:
 * Employee ID | Specialty | Modules | Experience
 *
 * Uses SVG -> PNG via @resvg/resvg-js (lightweight, zero Chromium/Puppeteer).
 *
 * @param {Array<object>} candidates
 * @param {object} [options]
 * @param {string} [options.heading]
 * @returns {Buffer}
 */
export function renderCandidateListPng(candidates, { heading = 'Available Profiles' } = {}) {
  const list = (Array.isArray(candidates) ? candidates : []).filter((c) => c && c.active !== false);
  const shown = list.slice(0, MAX_ROWS);
  const overflowCount = Math.max(0, list.length - shown.length);

  const width = 1120;
  const padX = 36;
  const headerHeight = 96;
  const colHeaderHeight = 46;
  const rowHeight = 56;
  const footerHeight = overflowCount > 0 ? 64 : 46;
  const rowsAreaHeight = Math.max(1, shown.length) * rowHeight;
  const height = headerHeight + colHeaderHeight + rowsAreaHeight + footerHeight + 24;

  const colX = {
    id: padX + 16,
    specialty: padX + 165,
    modules: padX + 430,
    exp: padX + 865,
  };

  const rowNodes =
    shown.length === 0
      ? `<text x="${width / 2}" y="${headerHeight + colHeaderHeight + 36}" text-anchor="middle" fill="#93a3ad" font-size="18" font-family="DejaVu Sans, Arial, sans-serif">No active employees assigned yet.</text>`
      : shown
          .map((c, idx) => {
            const y = headerHeight + colHeaderHeight + idx * rowHeight;
            const bg = idx % 2 === 0 ? '#111b21' : '#16232b';
            const id = escapeXml(truncateText(c.candidateId || '—', 14));
            const specialty = escapeXml(
              truncateText(c.title || c.roleLabel || 'ServiceNow Specialist', 28),
            );
            const modules = escapeXml(truncateText((c.modules || []).join(', ') || '—', 44));
            const exp = escapeXml(
              truncateText(
                c.serviceNowExperience || `${c.experienceYearsMin ?? 0}+ Years`,
                16,
              ),
            );
            const textY = y + 34;

            return `
      <rect x="${padX}" y="${y}" width="${width - padX * 2}" height="${rowHeight}" fill="${bg}" />
      <line x1="${padX}" y1="${y + rowHeight}" x2="${width - padX}" y2="${y + rowHeight}" stroke="#23333c" stroke-width="1" />
      <text x="${colX.id}" y="${textY}" fill="#39d8b2" font-size="17" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">${id}</text>
      <text x="${colX.specialty}" y="${textY}" fill="#e9edef" font-size="16" font-family="DejaVu Sans, Arial, sans-serif">${specialty}</text>
      <text x="${colX.modules}" y="${textY}" fill="#cfd8dc" font-size="16" font-family="DejaVu Sans, Arial, sans-serif">${modules}</text>
      <text x="${colX.exp}" y="${textY}" fill="#f0be4c" font-size="16" font-weight="600" font-family="DejaVu Sans, Arial, sans-serif">${exp}</text>`;
          })
          .join('\n');

  const safeHeading = escapeXml(truncateText(heading, 52));
  const subtitle = escapeXml(`${list.length} active profile${list.length === 1 ? '' : 's'} — reply with an Employee ID (e.g. EMP-101) for full details & CV`);
  const footerY = headerHeight + colHeaderHeight + rowsAreaHeight + 30;
  const overflowLine =
    overflowCount > 0
      ? `<text x="${padX + 16}" y="${footerY}" fill="#93a3ad" font-size="14" font-family="DejaVu Sans, Arial, sans-serif">+ ${overflowCount} more profile(s). Reply with modules or experience to narrow results.</text>`
      : `<text x="${padX + 16}" y="${footerY}" fill="#93a3ad" font-size="14" font-family="DejaVu Sans, Arial, sans-serif">EdgeExa • Anonymized Profile Summary (send Employee ID for CV)</text>`;

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="#0b141a" />
  <rect x="${padX}" y="20" width="8" height="54" rx="4" fill="#00a884" />
  <text x="${padX + 22}" y="46" fill="#e9edef" font-size="28" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">${safeHeading}</text>
  <text x="${padX + 22}" y="72" fill="#93a3ad" font-size="15" font-family="DejaVu Sans, Arial, sans-serif">${subtitle}</text>

  <rect x="${padX}" y="${headerHeight}" width="${width - padX * 2}" height="${colHeaderHeight}" rx="6" fill="#0d3b32" />
  <text x="${colX.id}" y="${headerHeight + 29}" fill="#ffffff" font-size="14" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">EMPLOYEE ID</text>
  <text x="${colX.specialty}" y="${headerHeight + 29}" fill="#ffffff" font-size="14" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">SPECIALTY</text>
  <text x="${colX.modules}" y="${headerHeight + 29}" fill="#ffffff" font-size="14" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">MODULES</text>
  <text x="${colX.exp}" y="${headerHeight + 29}" fill="#ffffff" font-size="14" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif">EXPERIENCE</text>

  ${rowNodes}
  ${overflowLine}
</svg>`;

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: { loadSystemFonts: true },
  });
  return resvg.render().asPng();
}
