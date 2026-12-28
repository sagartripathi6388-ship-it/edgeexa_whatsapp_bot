import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { handleBotMessage } from '../src/bot/flow.js';
import {
  DOCX_MIME_TYPE,
  PDF_MIME_TYPE,
  computeFileHash,
  detectCvFileType,
  extractCandidateFromCv,
  isDocxBuffer,
  isPdfBuffer,
  parseResumeTextHeuristic,
  parseResumeWithGemini,
  sanitizeCvFilename,
} from '../src/services/cvExtractor.js';
import { buildCandidateEmailContent } from '../src/services/mailer.js';
import { renderCandidateSnapshotPng } from '../src/services/snapshotImage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cvsDir = path.resolve(__dirname, '..', 'Cvs');

describe('cvExtractor validation & hashing', () => {
  it('validates PDF and DOCX magic bytes and rejects spoofed or legacy files', () => {
    const pdfBuf = Buffer.from('%PDF-1.7\nbody');
    assert.equal(isPdfBuffer(pdfBuf), true);
    assert.deepEqual(detectCvFileType(pdfBuf, 'resume.pdf'), {
      kind: 'pdf',
      mimeType: PDF_MIME_TYPE,
    });

    const fakeDocxBuf = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.alloc(32, 0),
      Buffer.from('word/document.xml', 'ascii'),
    ]);
    assert.equal(isDocxBuffer(fakeDocxBuf), true);
    assert.deepEqual(detectCvFileType(fakeDocxBuf, 'resume.docx'), {
      kind: 'docx',
      mimeType: DOCX_MIME_TYPE,
    });

    const arbitraryZip = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.alloc(32, 0),
      Buffer.from('xl/workbook.xml', 'ascii'),
    ]);
    assert.equal(isDocxBuffer(arbitraryZip), false);
    assert.equal(detectCvFileType(arbitraryZip, 'fake.docx'), null);

    assert.deepEqual(detectCvFileType(Buffer.from('legacy binary'), 'old.doc'), {
      kind: 'unsupported_doc',
      mimeType: 'application/msword',
    });
    assert.equal(detectCvFileType(Buffer.from('not a cv'), 'note.txt'), null);
  });

  it('sanitizes filenames against path traversal while keeping proper extension', () => {
    assert.equal(sanitizeCvFilename('../../etc/passwd.docx', 'EMP-105', 'docx'), 'passwd.docx');
    assert.equal(sanitizeCvFilename('My Resume (1).pdf', 'EMP-106', 'pdf'), 'My_Resume__1_.pdf');
    assert.equal(sanitizeCvFilename('', 'EMP-107', 'docx'), 'EMP-107-CV.docx');
    assert.equal(computeFileHash(Buffer.from('abc')).length, 64);
  });

  it('extracts structured ServiceNow details with offline heuristic parser and strips PII from summary', () => {
    const sampleText = [
      'Aarav Sharma',
      'Senior ServiceNow Developer',
      'Email: aarav@example.com | Phone: +91 9876543210',
      'Location: Hyderabad',
      'Availability: Immediate',
      'Work Shift: IST / European Hours',
      'Summary',
      '6+ years of ServiceNow experience implementing ITSM, CMDB, Discovery and Now Assist. Reach me at aarav@example.com.',
      'Certifications: CSA, CAD, CIS-ITSM, ITIL v4',
    ].join('\n');

    const { data, warnings } = parseResumeTextHeuristic(sampleText, 'Aarav_Sharma_Resume.docx');
    assert.equal(data.name, 'Aarav Sharma');
    assert.equal(data.platform, 'ServiceNow');
    assert.equal(data.experienceYearsMin, 6);
    assert.ok(data.modules.includes('ITSM'));
    assert.ok(data.modules.includes('Now Assist'));
    assert.ok(data.modules.includes('CMDB'));
    assert.ok(data.certifications.includes('CSA'));
    assert.ok(data.certifications.includes('CAD'));
    assert.ok(data.certifications.includes('CIS-ITSM'));
    assert.ok(data.certifications.includes('ITIL v4'));
    assert.equal(data.location, 'Hyderabad');
    assert.equal(data.availability, 'Immediate');
    assert.doesNotMatch(data.summary, /aarav@example\.com|9876543210/);
    assert.ok(warnings.some((w) => /GEMINI_API_KEY/i.test(w)));

    const dupMods = parseResumeTextHeuristic(
      'John Doe\nServiceNow Developer\n5+ years experience with Integration Hub and IntegrationHub.',
      'John_Doe.docx',
    );
    assert.equal(
      dupMods.data.modules.filter((m) => m.toLowerCase() === 'integrationhub').length,
      1,
    );
    assert.equal(dupMods.data.availability, 'Immediate');
    assert.equal(
      dupMods.warnings.some((w) => /Availability not specified/i.test(w)),
      false,
    );

    const withNotice = parseResumeTextHeuristic(
      'Jane Doe\nServiceNow Consultant\nNotice Period: 30 Days\n4+ years ITSM.',
      'Jane_Doe.docx',
    );
    assert.equal(withNotice.data.availability, '30 Days');
  });

  it('retries transient Gemini 503 errors, falls back to backup model, and fails fast on 401', async () => {
    const okResponse = () => ({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    name: 'Retry User',
                    platform: 'ServiceNow',
                    modules: ['ITSM'],
                    experienceYearsMin: 4,
                  }),
                },
              ],
            },
          },
        ],
      }),
    });
    const errResponse = (status, message) => ({
      ok: false,
      status,
      json: async () => ({ error: { message } }),
    });

    // 1) 503 then 200 on primary
    const urls1 = [];
    const r1 = await parseResumeWithGemini({
      text: 'ServiceNow ITSM resume text',
      filename: 'a.pdf',
      apiKey: 'test-key',
      model: 'gemini-3.5-flash-lite',
      backupModels: ['gemini-3.1-flash-lite'],
      retryDelayMs: 0,
      fetchImpl: async (url) => {
        urls1.push(url);
        return urls1.length === 1 ? errResponse(503, 'high demand') : okResponse();
      },
    });
    assert.equal(urls1.length, 2);
    assert.equal(r1.modelUsed, 'gemini-3.5-flash-lite');
    assert.equal(r1.data.availability, 'Immediate');

    // 2) 503, 503 on primary -> fallback to backup model
    const urls2 = [];
    const r2 = await parseResumeWithGemini({
      text: 'ServiceNow ITSM resume text',
      filename: 'b.pdf',
      apiKey: 'test-key',
      model: 'gemini-3.5-flash-lite',
      backupModels: ['gemini-3.1-flash-lite'],
      retryDelayMs: 0,
      fetchImpl: async (url) => {
        urls2.push(url);
        return url.includes('gemini-3.1-flash-lite')
          ? okResponse()
          : errResponse(503, 'high demand');
      },
    });
    assert.equal(urls2.length, 3);
    assert.equal(r2.modelUsed, 'gemini-3.1-flash-lite');

    // 3) 404 skips retry and immediately jumps to backup
    const urls3 = [];
    const r3 = await parseResumeWithGemini({
      text: 'ServiceNow ITSM resume text',
      filename: 'c.pdf',
      apiKey: 'test-key',
      model: 'gemini-2.5-flash',
      backupModels: ['gemini-3.1-flash-lite'],
      retryDelayMs: 0,
      fetchImpl: async (url) => {
        urls3.push(url);
        return url.includes('gemini-2.5-flash') ? errResponse(404, 'not found') : okResponse();
      },
    });
    assert.equal(urls3.length, 2);
    assert.equal(r3.modelUsed, 'gemini-3.1-flash-lite');

    // 4) 401 fails fast without retrying or hitting backup
    let calls4 = 0;
    await assert.rejects(
      () =>
        parseResumeWithGemini({
          text: 'ServiceNow ITSM resume text',
          filename: 'd.pdf',
          apiKey: 'bad-key',
          model: 'gemini-3.5-flash-lite',
          backupModels: ['gemini-3.1-flash-lite'],
          retryDelayMs: 0,
          fetchImpl: async () => {
            calls4 += 1;
            return errResponse(401, 'invalid key');
          },
        }),
      /HTTP 401/,
    );
    assert.equal(calls4, 1);
  });

  it('parses every real sample CV in Cvs/ (PDF + DOCX) without errors', async () => {
    const entries = await fs.readdir(cvsDir).catch(() => []);
    const cvFiles = entries.filter((f) => /\.(pdf|docx)$/i.test(f));
    assert.ok(cvFiles.length > 0, 'Expected sample CVs in Cvs/ directory');

    for (const file of cvFiles) {
      const buf = await fs.readFile(path.join(cvsDir, file));
      const result = await extractCandidateFromCv({ buffer: buf, filename: file });
      assert.equal(result.extractionMode, 'heuristic');
      assert.equal(result.cvFileHash.length, 64);
      assert.ok(result.extracted.name.length >= 2, `Expected parsed name for ${file}`);
      assert.ok(['pdf', 'docx'].includes(result.kind));
    }
  });
});

describe('snapshotImage & DOCX email routing', () => {
  it('renders a valid branded Profile Snapshot PNG and escapes XML safely', () => {
    const png = renderCandidateSnapshotPng({
      candidateId: 'EMP-104',
      name: 'Rohan <Admin> & Co',
      platform: 'ServiceNow',
      title: 'ITSM / Now Assist',
      roleLabel: 'ServiceNow Specialist',
      modules: ['ITSM', 'Now Assist', 'CMDB'],
      itExperience: '6+ Years',
      serviceNowExperience: '6+ Years',
      availability: 'Immediate',
      location: 'Remote (IND)',
      workShift: 'IST / EU Hours',
      salaryRange: 'SECRET-25-LPA',
      certifications: ['CSA', 'CAD', 'CIS-ITSM'],
      keyProject: {
        clientLocation: 'Europe',
        industry: 'Healthcare',
        products: ['ServiceNow ITSM', 'Now Assist'],
        implementations: 'Implemented GenAI summarization & SLA workflows.',
      },
      businessOutcomes: [
        { module: 'Now Assist', description: 'Reduced mean time to resolve tickets significantly.' },
      ],
      summary: 'Strong hands-on delivery across Healthcare & ITSM automation.',
    });
    assert.ok(Buffer.isBuffer(png));
    assert.ok(png.length > 10_000);
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    // Very long Title / Headline & roleLabel must wrap cleanly and remain a valid PNG.
    const longTitlePng = renderCandidateSnapshotPng({
      candidateId: 'EMP-205',
      name: 'Long Title Candidate',
      platform: 'ServiceNow',
      title: 'ITSM / ITOM Visibility / CMDB / CSDM / Now Assist / Workplace Service Delivery Specialist',
      roleLabel: 'Senior Principal ServiceNow Enterprise Platform Architect & Implementation Consultant',
      modules: ['ITSM', 'ITOM', 'CMDB', 'CSDM', 'Now Assist'],
      experienceYearsMin: 10,
      availability: 'Immediate',
    });
    assert.ok(Buffer.isBuffer(longTitlePng));
    assert.ok(longTitlePng.length > 10_000);
    assert.deepEqual([...longTitlePng.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  it('prefers uploaded cvImageUrl when set and falls back to generated_snapshot when missing', () => {
    const botConfig = {
      rep: { name: 'Rep', role: '', phone: '+91-9000000000', email: '', hours: '' },
      wakeWords: ['edgeexa'],
      isGroupSession: true,
      groupTriggered: true,
    };

    const withImg = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', matchedCandidateIds: ['EMP-101'], requirement: {} },
      text: '101',
      candidates: [
        {
          candidateId: 'EMP-101',
          name: 'Test User',
          modules: ['ITSM'],
          experienceYearsMin: 5,
          cvImageUrl: 'https://res.cloudinary.com/demo/image/upload/emp-101.jpg',
          active: true,
        },
      ],
      config: botConfig,
    });
    assert.equal(withImg.replies[0].type, 'image');

    const withoutImg = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', matchedCandidateIds: ['EMP-101'], requirement: {} },
      text: '101',
      candidates: [
        {
          candidateId: 'EMP-101',
          name: 'Test User',
          modules: ['ITSM'],
          experienceYearsMin: 5,
          cvImageUrl: null,
          salaryRange: 'SECRET-30-LPA',
          active: true,
        },
      ],
      config: botConfig,
    });
    assert.equal(withoutImg.replies[0].type, 'generated_snapshot');
    assert.doesNotMatch(JSON.stringify(withoutImg.replies), /SECRET-30-LPA|salary/i);
  });

  it('labels DOCX CVs accurately in outbound email content', () => {
    const docxEmail = buildCandidateEmailContent({
      candidates: [
        {
          candidateId: 'EMP-108',
          name: 'Docx Candidate',
          modules: ['ITSM'],
          experienceYearsMin: 4,
          cvPdfUrl: 'https://res.cloudinary.com/demo/raw/upload/emp-108-cv.docx',
          cvPdfFilename: 'Docx_Candidate.docx',
          cvMimeType: DOCX_MIME_TYPE,
        },
      ],
    });
    assert.match(docxEmail.html, /Download Full CV \(DOCX\)/);
    assert.match(docxEmail.text, /Full CV \(DOCX\):/);
    assert.doesNotMatch(docxEmail.html, /View Full CV/);
  });
});
