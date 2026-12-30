import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import { DEFAULT_MASK_POLICY, maskCandidateForMarket } from './candidateMasker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOGO_PATH = path.resolve(__dirname, '..', 'assets', 'edgeexa-logo.png');

const COLORS = {
  navy: '#0B3558',
  slate: '#1E293B',
  yellow: '#FFE320',
  textDark: '#0F172A',
  textBody: '#334155',
  textMuted: '#64748B',
  border: '#E2E8F0',
  surface: '#F8FAFC',
  white: '#FFFFFF',
  accentBlue: '#0284C7',
};

let cachedLogoBuffer = null;
function getLogoBuffer() {
  if (cachedLogoBuffer !== null) return cachedLogoBuffer;
  try {
    cachedLogoBuffer = fs.readFileSync(LOGO_PATH);
  } catch {
    cachedLogoBuffer = false;
  }
  return cachedLogoBuffer;
}

function safePdfText(val) {
  return String(val ?? '')
    .replace(/[\r\t]+/g, ' ')
    .replace(/[^\x20-\x7E\n\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u20B9]/g, (ch) => {
      // Standard PDFKit Helvetica (WinAnsiEncoding) drops/garbles emojis and non-Latin scripts.
      if (ch === '–' || ch === '—') return '-';
      if (ch === '•') return '-';
      if (ch === '₹') return 'INR ';
      return '';
    })
    .replace(/₹/g, 'INR ')
    .replace(/•/g, '-')
    .replace(/–|—/g, '-')
    .replace(/‘|’/g, "'")
    .replace(/“|”/g, '"')
    .trim();
}

/**
 * Generates a fresh, zero-PII, EdgeExa-branded A4 PDF from a candidate's
 * Market-masked fields. Always safe for external client sharing:
 * - Contains NO original PDF bytes, hyperlinks, or author metadata.
 * - Automatically masks input if caller did not pre-mask.
 */
export function renderCandidateMaskedPdfBuffer(candidate, { policy = DEFAULT_MASK_POLICY } = {}) {
  const masked = candidate?._isMasked ? candidate : maskCandidateForMarket(candidate, policy);
  const safeId = safePdfText(String(masked.candidateId || 'PROFILE').toUpperCase());
  const displayName = safePdfText(masked.name || safeId);
  const platform = safePdfText(masked.platform || 'ServiceNow');
  const title = safePdfText(
    masked.title ||
      (Array.isArray(masked.modules) && masked.modules.length > 0
        ? masked.modules.slice(0, 3).join(' / ')
        : `${platform} Specialist`),
  );
  const roleLabel = safePdfText(masked.roleLabel || `${platform} Specialist`);
  const itExp = safePdfText(masked.itExperience || masked.serviceNowExperience || `${masked.experienceYearsMin ?? 0}+ Years`);
  const platformExp = safePdfText(masked.serviceNowExperience || `${masked.experienceYearsMin ?? 0}+ Years`);
  const availability = safePdfText(masked.availability || 'On request');
  const location = safePdfText(masked.location || '');
  const workShift = safePdfText(masked.workShift || '');
  const salaryRange = safePdfText(masked.salaryRange || '');
  const modules = (Array.isArray(masked.modules) ? masked.modules : [])
    .map((m) => safePdfText(m))
    .filter(Boolean);
  const certifications = (Array.isArray(masked.certifications) ? masked.certifications : [])
    .map((c) => safePdfText(c))
    .filter(Boolean);
  const summary = safePdfText(masked.summary || '');
  const keyProject = masked.keyProject && typeof masked.keyProject === 'object' ? masked.keyProject : {};
  const outcomes = Array.isArray(masked.businessOutcomes)
    ? masked.businessOutcomes
        .filter((o) => o && o.module && o.description)
        .map((o) => ({ module: safePdfText(o.module), description: safePdfText(o.description) }))
    : [];

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 40, bottom: 52, left: 42, right: 42 },
      bufferPages: true,
      info: {
        Title: `${safeId} - EdgeExa Profile`,
        Author: 'EdgeExa',
        Creator: 'EdgeExa Sourcing Platform',
        Subject: 'Masked Candidate Profile',
      },
    });

    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));

    const pageW = doc.page.width;
    const contentX = 42;
    const contentW = pageW - contentX * 2;
    const bottomLimit = doc.page.height - 64;

    const ensureSpace = (neededHeight) => {
      if (doc.y + neededHeight > bottomLimit) {
        doc.addPage();
        doc.y = 44;
      }
    };

    const drawSectionHeading = (label) => {
      ensureSpace(44);
      const y = doc.y;
      doc
        .rect(contentX, y + 2, 4, 15)
        .fill(COLORS.yellow);
      doc
        .fillColor(COLORS.navy)
        .font('Helvetica-Bold')
        .fontSize(12)
        .text(label.toUpperCase(), contentX + 12, y + 2, { width: contentW - 12 });
      doc
        .moveTo(contentX, y + 22)
        .lineTo(contentX + contentW, y + 22)
        .lineWidth(0.75)
        .strokeColor(COLORS.border)
        .stroke();
      doc.y = y + 30;
    };

    // --- Header Banner ---
    doc.rect(0, 0, pageW, 118).fill(COLORS.navy);
    doc.rect(0, 118, pageW, 5).fill(COLORS.yellow);

    const logoBuf = getLogoBuffer();
    let textStartX = contentX;
    if (logoBuf) {
      try {
        doc.roundedRect(contentX, 24, 68, 66, 8).fill(COLORS.white);
        doc.image(logoBuf, contentX + 5, 29, { fit: [58, 56], align: 'center', valign: 'center' });
        textStartX = contentX + 82;
      } catch {
        textStartX = contentX;
      }
    }

    // Yellow ID badge (top right)
    const badgeW = 112;
    const badgeX = pageW - contentX - badgeW;
    doc.roundedRect(badgeX, 26, badgeW, 28, 6).fill(COLORS.yellow);
    doc
      .fillColor(COLORS.textDark)
      .font('Helvetica-Bold')
      .fontSize(12)
      .text(safeId, badgeX, 34, { width: badgeW, align: 'center' });
    doc
      .fillColor('#CBD5E1')
      .font('Helvetica-Bold')
      .fontSize(7.5)
      .text('MASKED MARKET PROFILE', badgeX - 18, 62, { width: badgeW + 18, align: 'right' });

    const headerTextW = badgeX - textStartX - 14;
    doc
      .fillColor(COLORS.white)
      .font('Helvetica-Bold')
      .fontSize(20)
      .text(displayName, textStartX, 28, { width: headerTextW, ellipsis: true, lineBreak: false });
    doc
      .fillColor(COLORS.yellow)
      .font('Helvetica-Bold')
      .fontSize(11.5)
      .text(title, textStartX, 55, { width: headerTextW, height: 28, ellipsis: true });
    const subtitle = roleLabel.toLowerCase().startsWith(platform.toLowerCase())
      ? roleLabel
      : `${platform}  |  ${roleLabel}`;
    doc
      .fillColor('#E2E8F0')
      .font('Helvetica')
      .fontSize(9.5)
      .text(subtitle, textStartX, 87, { width: headerTextW, ellipsis: true, lineBreak: false });

    doc.y = 140;

    // --- Key Facts Card ---
    const facts = [
      ['IT Experience', itExp],
      [`${platform} Experience`, platformExp],
      ['Availability', availability],
    ];
    if (location) facts.push(['Location', location]);
    if (workShift) facts.push(['Work Shift', workShift]);
    if (salaryRange) facts.push(['Rate / Salary Range', salaryRange]);

    const rows = Math.ceil(facts.length / 2);
    const cellH = 34;
    const cardH = rows * cellH + 18;
    const cardY = doc.y;
    doc.roundedRect(contentX, cardY, contentW, cardH, 8).fillAndStroke(COLORS.surface, COLORS.border);

    facts.forEach(([label, value], idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const fx = contentX + 16 + col * (contentW / 2 - 4);
      const fy = cardY + 12 + row * cellH;
      const fw = contentW / 2 - 28;
      doc
        .fillColor(COLORS.textMuted)
        .font('Helvetica-Bold')
        .fontSize(8)
        .text(label.toUpperCase(), fx, fy, { width: fw, lineBreak: false });
      doc
        .fillColor(COLORS.textDark)
        .font('Helvetica-Bold')
        .fontSize(10.5)
        .text(value || 'On request', fx, fy + 11, { width: fw, ellipsis: true, lineBreak: false });
    });

    doc.y = cardY + cardH + 20;

    // --- Core Modules ---
    if (modules.length > 0) {
      drawSectionHeading('Core Modules & Skills');
      doc
        .fillColor(COLORS.textBody)
        .font('Helvetica')
        .fontSize(10.5)
        .text(modules.join('   |   '), contentX, doc.y, { width: contentW, lineGap: 4 });
      doc.moveDown(1.1);
    }

    // --- Certifications ---
    if (certifications.length > 0) {
      drawSectionHeading('Certifications');
      doc
        .fillColor(COLORS.textBody)
        .font('Helvetica')
        .fontSize(10.5)
        .text(certifications.join('   |   '), contentX, doc.y, { width: contentW, lineGap: 4 });
      doc.moveDown(1.1);
    }

    // --- Executive Summary ---
    if (summary) {
      drawSectionHeading('Executive Summary');
      doc
        .fillColor(COLORS.textBody)
        .font('Helvetica')
        .fontSize(10.2)
        .text(summary, contentX, doc.y, { width: contentW, lineGap: 3.5 });
      doc.moveDown(1.1);
    }

    // --- Key Project Highlights ---
    const kpItems = [];
    if (keyProject.clientLocation) kpItems.push(['Client Location', safePdfText(keyProject.clientLocation)]);
    if (keyProject.industry) kpItems.push(['Industry', safePdfText(keyProject.industry)]);
    if (Array.isArray(keyProject.products) && keyProject.products.length > 0) {
      kpItems.push(['Products / Modules', keyProject.products.map((p) => safePdfText(p)).filter(Boolean).join(', ')]);
    }
    if (keyProject.domainExpertise) kpItems.push(['Domain Expertise', safePdfText(keyProject.domainExpertise)]);
    if (keyProject.implementations) kpItems.push(['Key Implementation', safePdfText(keyProject.implementations)]);

    if (kpItems.length > 0) {
      drawSectionHeading('Key Project Highlights');
      for (const [label, value] of kpItems) {
        ensureSpace(28);
        doc
          .fillColor(COLORS.textDark)
          .font('Helvetica-Bold')
          .fontSize(10)
          .text(`${label}: `, contentX, doc.y, { width: contentW, continued: true })
          .fillColor(COLORS.textBody)
          .font('Helvetica')
          .text(value, { width: contentW, lineGap: 3 });
        doc.moveDown(0.35);
      }
      doc.moveDown(0.7);
    }

    // --- Key Business Outcomes ---
    if (outcomes.length > 0) {
      drawSectionHeading('Key Business Outcomes');
      for (const o of outcomes) {
        ensureSpace(30);
        const bulletY = doc.y;
        doc.circle(contentX + 6, bulletY + 5.5, 2.5).fill(COLORS.accentBlue);
        doc
          .fillColor(COLORS.textDark)
          .font('Helvetica-Bold')
          .fontSize(10)
          .text(`${o.module}: `, contentX + 16, bulletY, { width: contentW - 16, continued: true })
          .fillColor(COLORS.textBody)
          .font('Helvetica')
          .text(o.description, { width: contentW - 16, lineGap: 3 });
        doc.moveDown(0.45);
      }
    }

    // --- Footer on every page ---
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i += 1) {
      doc.switchToPage(i);
      const footerY = doc.page.height - 34;
      doc
        .moveTo(contentX, footerY - 8)
        .lineTo(contentX + contentW, footerY - 8)
        .lineWidth(0.5)
        .strokeColor(COLORS.border)
        .stroke();
      doc
        .fillColor(COLORS.textMuted)
        .font('Helvetica')
        .fontSize(8.5)
        .text(
          `EdgeExa  |  Swiftly. Rightly.  |  Confidential Market Profile (${safeId})`,
          contentX,
          footerY,
          { width: contentW - 80, lineBreak: false },
        )
        .text(`Page ${i + 1} of ${range.count}`, contentX + contentW - 76, footerY, {
          width: 76,
          align: 'right',
          lineBreak: false,
        });
    }

    doc.end();
  });
}
