import { Resvg } from '@resvg/resvg-js';
import { escapeXml, getLogoDataUri, truncateText, wrapTextLines } from './listImage.js';

const FONT = 'DejaVu Sans, Liberation Sans, Arial, sans-serif';
const PALETTE = {
  sidebarBg: '#0B3558',
  sidebarDivider: '#1B4B75',
  accentYellow: '#FFE320',
  white: '#FFFFFF',
  canvasAlt: '#F8FAFC',
  headingDark: '#0F172A',
  accentBlue: '#0284C7',
  bodyText: '#1E293B',
  mutedText: '#475569',
  border: '#E2E8F0',
};

function renderBulletBlock({ title, body, x, y, maxChars, maxLines, titleSize, bodySize, lineStep }) {
  const lines = wrapTextLines(body, maxChars, maxLines);
  const svgLines = [];
  let cursorY = y;

  // Bullet dot aligned with first line
  svgLines.push(`<circle cx="${x - 24}" cy="${cursorY - Math.round(bodySize * 0.34)}" r="7" fill="${PALETTE.accentBlue}" />`);

  if (title) {
    lines.forEach((line, idx) => {
      const prefix =
        idx === 0
          ? `<tspan font-weight="700" font-size="${titleSize}" fill="${PALETTE.headingDark}">${escapeXml(title)}: </tspan>`
          : '';
      svgLines.push(
        `<text x="${x}" y="${cursorY}" fill="${PALETTE.bodyText}" font-size="${bodySize}" font-weight="400" font-family="${FONT}">${prefix}${escapeXml(line)}</text>`,
      );
      cursorY += lineStep;
    });
  } else {
    lines.forEach((line) => {
      svgLines.push(
        `<text x="${x}" y="${cursorY}" fill="${PALETTE.bodyText}" font-size="${bodySize}" font-weight="400" font-family="${FONT}">${escapeXml(line)}</text>`,
      );
      cursorY += lineStep;
    });
  }

  return { svg: svgLines.join('\n  '), nextY: cursorY };
}

function renderSidebarField({ label, value, x, y, maxChars }) {
  const lines = wrapTextLines(value || 'On request', maxChars, 2);
  const parts = [
    `<text x="${x}" y="${y}" fill="${PALETTE.accentYellow}" font-size="24" font-weight="700" letter-spacing="1" font-family="${FONT}">${escapeXml(label.toUpperCase())}</text>`,
  ];
  let cy = y + 38;
  for (const line of lines) {
    parts.push(
      `<text x="${x}" y="${cy}" fill="${PALETTE.white}" font-size="30" font-weight="600" font-family="${FONT}">${escapeXml(line)}</text>`,
    );
    cy += 38;
  }
  return { svg: parts.join('\n  '), nextY: cy + 22 };
}

/**
 * Renders an EdgeExa-branded Profile Snapshot PNG directly from candidate metadata.
 * Used as the automatic fallback whenever no manual `cvImageUrl` has been uploaded.
 *
 * Strictly NEVER includes `salaryRange` or private contact fields.
 */
export function renderCandidateSnapshotPng(candidate) {
  const c = candidate && typeof candidate === 'object' ? candidate : {};
  const width = 1800;
  const sidebarW = 540;
  const mainX = sidebarW + 76;
  const mainContentX = mainX + 32;
  const mainRightPad = 68;
  const mainWidth = width - mainX - mainRightPad;
  const wrapChars = 62;

  const platform = truncateText(c.platform || 'ServiceNow', 24);
  const candidateId = truncateText(c.candidateId || 'DRAFT', 14).toUpperCase();
  const displayName = truncateText(c.name || 'Candidate Profile', 30);
  const titleRaw = String(
    c.title ||
      (Array.isArray(c.modules) && c.modules.length > 0
        ? c.modules.slice(0, 3).join(' / ')
        : `${platform} Specialist`),
  )
    .trim()
    .replace(/\s+/g, ' ');
  const title = truncateText(titleRaw, 120);
  const roleLabel = truncateText(c.roleLabel || `${platform} Specialist`, 100);
  const modules = Array.isArray(c.modules) ? c.modules.map((m) => String(m).trim()).filter(Boolean) : [];
  const certs = Array.isArray(c.certifications)
    ? c.certifications.map((cert) => String(cert).trim()).filter(Boolean)
    : [];
  const expLabel = truncateText(
    c.serviceNowExperience || `${Number(c.experienceYearsMin || 0)}+ Years`,
    22,
  );
  const itExpLabel = truncateText(c.itExperience || expLabel, 22);

  // --- Left Sidebar Layout ---
  const sideNodes = [];
  const logoUri = getLogoDataUri();
  if (logoUri) {
    sideNodes.push(
      `<rect x="64" y="58" width="150" height="142" rx="18" fill="${PALETTE.white}" />`,
      `<image href="${logoUri}" x="76" y="70" width="126" height="118" preserveAspectRatio="xMidYMid meet" />`,
    );
  } else {
    sideNodes.push(
      `<rect x="64" y="58" width="132" height="132" rx="18" fill="${PALETTE.accentYellow}" />`,
      `<text x="130" y="138" text-anchor="middle" fill="${PALETTE.sidebarBg}" font-size="48" font-weight="800" font-family="${FONT}">EX</text>`,
    );
  }

  // Profile ID badge
  sideNodes.push(
    `<rect x="64" y="236" width="236" height="62" rx="12" fill="${PALETTE.accentYellow}" />`,
    `<text x="182" y="279" text-anchor="middle" fill="${PALETTE.headingDark}" font-size="32" font-weight="800" font-family="${FONT}">${escapeXml(candidateId)}</text>`,
    `<line x1="64" y1="328" x2="${sidebarW - 56}" y2="328" stroke="${PALETTE.sidebarDivider}" stroke-width="2" />`,
  );

  let sideY = 382;
  const sidebarFields = [
    ['Name', displayName],
    ['IT Experience', itExpLabel],
    [`${platform} Experience`, expLabel],
    ['Availability', c.availability || 'On request'],
    ['Location', c.location || 'Remote'],
    ['Work Shift', c.workShift || 'Flexible'],
  ];
  for (const [label, value] of sidebarFields) {
    const rendered = renderSidebarField({
      label,
      value: truncateText(value, 36),
      x: 64,
      y: sideY,
      maxChars: 22,
    });
    sideNodes.push(rendered.svg);
    sideY = rendered.nextY;
  }

  // --- Right Main Panel Layout ---
  const mainNodes = [];
  let mainY = 108;

  // Dynamically scale and wrap Title / Headline so long titles never clip or overflow.
  let titleFontSize = 66;
  let titleMaxChars = 24;
  let titleLineStep = 76;
  if (title.length > 60) {
    titleFontSize = 40;
    titleMaxChars = 42;
    titleLineStep = 50;
  } else if (title.length > 36) {
    titleFontSize = 46;
    titleMaxChars = 36;
    titleLineStep = 56;
  } else if (title.length > 22) {
    titleFontSize = 54;
    titleMaxChars = 30;
    titleLineStep = 64;
  }

  const titleLines = wrapTextLines(title, titleMaxChars, 3);
  for (const line of titleLines) {
    mainNodes.push(
      `<text x="${mainX}" y="${mainY}" fill="${PALETTE.headingDark}" font-size="${titleFontSize}" font-weight="800" font-family="${FONT}">${escapeXml(line)}</text>`,
    );
    mainY += titleLineStep;
  }
  mainY += Math.max(0, 52 - titleLineStep) + 2;

  const subtitleText = roleLabel.toLowerCase().startsWith(platform.toLowerCase())
    ? roleLabel
    : `${platform}  •  ${roleLabel}`;
  const subtitleLines = wrapTextLines(subtitleText, 56, 2);
  for (const line of subtitleLines) {
    mainNodes.push(
      `<text x="${mainX}" y="${mainY}" fill="${PALETTE.mutedText}" font-size="28" font-weight="600" font-family="${FONT}">${escapeXml(line)}</text>`,
    );
    mainY += 36;
  }
  mainY -= 4;
  mainNodes.push(
    `<rect x="${mainX}" y="${mainY}" width="${mainWidth}" height="5" rx="2.5" fill="${PALETTE.border}" />`,
    `<rect x="${mainX}" y="${mainY}" width="180" height="5" rx="2.5" fill="${PALETTE.accentYellow}" />`,
  );
  mainY += 66;

  // Section heading
  mainNodes.push(
    `<text x="${mainX}" y="${mainY}" fill="${PALETTE.accentBlue}" font-size="34" font-weight="800" font-family="${FONT}">Profile Brief:</text>`,
  );
  mainY += 54;

  const bullets = [];
  const summaryText = String(c.summary || '').trim();
  bullets.push({
    title: '',
    body:
      summaryText ||
      `${platform} specialist with ${expLabel} experience focused on ${modules.join(', ') || 'enterprise delivery'}.`,
    maxLines: 4,
  });

  if (modules.length > 0) {
    bullets.push({
      title: 'Core Modules',
      body: modules.join(', '),
      maxLines: Infinity,
    });
  }

  if (certs.length > 0) {
    bullets.push({
      title: 'Certifications',
      body: certs.join(', '),
      maxLines: 3,
    });
  }

  const kp = c.keyProject && typeof c.keyProject === 'object' ? c.keyProject : null;
  if (kp) {
    const kpParts = [];
    if (kp.clientLocation) kpParts.push(`Client Location: ${String(kp.clientLocation).trim()}`);
    if (kp.industry) kpParts.push(`Industry: ${String(kp.industry).trim()}`);
    if (Array.isArray(kp.products) && kp.products.length > 0) {
      kpParts.push(`Product: ${kp.products.map((p) => String(p).trim()).filter(Boolean).join(', ')}`);
    }
    if (kp.implementations) kpParts.push(`Implementations: ${String(kp.implementations).trim()}`);
    if (kp.domainExpertise) kpParts.push(`Domain Expertise: ${String(kp.domainExpertise).trim()}`);
    if (kpParts.length > 0) {
      bullets.push({
        title: 'Key Project Experience',
        body: kpParts.join(' | '),
        maxLines: 7,
      });
    }
  }

  const outcomes = Array.isArray(c.businessOutcomes) ? c.businessOutcomes.slice(0, 3) : [];
  for (const outcome of outcomes) {
    if (!outcome?.description) continue;
    bullets.push({
      title: outcome.module ? `${String(outcome.module).trim()} Outcome` : 'Business Outcome',
      body: String(outcome.description).trim(),
      maxLines: 5,
    });
  }

  for (const bullet of bullets) {
    const rendered = renderBulletBlock({
      title: bullet.title,
      body: bullet.body,
      x: mainContentX,
      y: mainY,
      maxChars: bullet.title ? Math.max(46, wrapChars - 6) : wrapChars,
      maxLines: bullet.maxLines,
      titleSize: 27,
      bodySize: 27,
      lineStep: 38,
    });
    mainNodes.push(rendered.svg);
    mainY = rendered.nextY + 22;
  }

  const footerH = 76;
  const contentBottom = Math.max(sideY + 30, mainY + 28, 920);
  const height = contentBottom + footerH;

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="${PALETTE.white}" />
  <rect width="${sidebarW}" height="${height}" fill="${PALETTE.sidebarBg}" />
  <rect x="${sidebarW}" y="0" width="10" height="${height}" fill="${PALETTE.accentYellow}" />

  ${sideNodes.join('\n  ')}
  ${mainNodes.join('\n  ')}

  <rect x="${sidebarW + 10}" y="${height - footerH}" width="${width - sidebarW - 10}" height="${footerH}" fill="${PALETTE.canvasAlt}" />
  <line x1="${sidebarW + 10}" y1="${height - footerH}" x2="${width}" y2="${height - footerH}" stroke="${PALETTE.border}" stroke-width="2" />
  <text x="${mainX}" y="${height - 29}" fill="${PALETTE.mutedText}" font-size="25" font-weight="600" font-family="${FONT}">EdgeExa  •  Swiftly. Rightly.  •  Profile Snapshot</text>
  <text x="${width - mainRightPad}" y="${height - 29}" text-anchor="end" fill="${PALETTE.mutedText}" font-size="23" font-weight="500" font-family="${FONT}">${escapeXml(candidateId)}</text>
</svg>`;

  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: { loadSystemFonts: true },
  });
  return resvg.render().asPng();
}
