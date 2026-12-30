import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractText } from 'unpdf';
import { marketMaskPolicySchema } from '../src/config/settings.js';
import { Candidate } from '../src/models/Candidate.js';
import { Settings } from '../src/models/Settings.js';
import {
  DEFAULT_MASK_POLICY,
  getSafeMaskedFilename,
  maskCandidateForMarket,
  maskDisplayName,
  scrubMarketText,
} from '../src/services/candidateMasker.js';
import { isPdfBuffer } from '../src/services/cvExtractor.js';
import { buildCandidateEmailContent } from '../src/services/mailer.js';
import { renderCandidateMaskedPdfBuffer } from '../src/services/maskedCvPdf.js';

describe('Market CV masking & branded PDF generation', () => {
  const sampleCandidate = {
    candidateId: 'EMP-101',
    name: 'Aarav Sharma',
    platform: 'ServiceNow',
    title: 'Senior ITSM / ITOM Architect',
    roleLabel: 'ServiceNow Architect',
    modules: ['ITSM', 'ITOM', 'CMDB', 'Now Assist'],
    itExperience: '10+ Years',
    serviceNowExperience: '8+ Years',
    experienceYearsMin: 8,
    availability: 'Immediate',
    location: 'Bengaluru, India',
    workShift: 'IST / UK Overlap',
    salaryRange: '₹22–28 LPA',
    contactPhone: '+91 9876543210',
    contactEmail: 'aarav.sharma@personal.com',
    linkedinUrl: 'https://linkedin.com/in/aarav-sharma',
    certifications: ['CSA', 'CAD', 'CIS-ITSM'],
    keyProject: {
      clientLocation: 'New York, USA',
      industry: 'Banking',
      products: ['ITSM', 'CMDB'],
      implementations: 'Led Aarav Sharma rollout from 2019 - 2024; contact aarav@example.com or +91 9876543210.',
      domainExpertise: 'Enterprise banking workflows.',
    },
    businessOutcomes: [
      {
        module: 'ITSM',
        description: 'Delivered 40% faster MTTR; see https://github.com/aaravsharma for notes.',
      },
    ],
    summary: 'Aarav Sharma (Sharma) built ITSM platforms from 2019 - 2024. Email: aarav.sharma@personal.com',
    cvImageUrl: 'https://res.cloudinary.com/demo/image/upload/raw-screenshot.png',
    cvPdfUrl: 'https://res.cloudinary.com/demo/raw/upload/Aarav_Sharma_Original.pdf',
    cvPdfFilename: 'Aarav_Sharma_Original.pdf',
  };

  it('masks names accurately across FIRST_INITIAL, FIRST_ONLY, and ID_ONLY modes', () => {
    assert.equal(maskDisplayName('Aarav Sharma', 'EMP-101', 'FIRST_INITIAL'), 'Aarav S.');
    assert.equal(maskDisplayName('Dr. Priya K. Nair', 'EMP-102', 'FIRST_INITIAL'), 'Priya N.');
    assert.equal(maskDisplayName('Aarav', 'EMP-103', 'FIRST_INITIAL'), 'Aarav');
    assert.equal(maskDisplayName('Aarav Sharma', 'EMP-101', 'FIRST_ONLY'), 'Aarav');
    assert.equal(maskDisplayName('Aarav Sharma', 'EMP-101', 'ID_ONLY'), 'EMP-101');
  });

  it('scrubs contact info, URLs, and full/last names without stripping year ranges', () => {
    const scrubbed = scrubMarketText(sampleCandidate.summary, sampleCandidate.name, 'Aarav S.');
    assert.doesNotMatch(scrubbed, /Sharma/i);
    assert.doesNotMatch(scrubbed, /aarav\.sharma@personal\.com/i);
    assert.match(scrubbed, /2019 - 2024/);
    assert.match(scrubbed, /Aarav S\./);

    const scrubbedUrl = scrubMarketText(
      'Profile: https://linkedin.com/in/aarav-sharma call +91 9876543210',
      'Aarav Sharma',
      'Aarav S.',
    );
    assert.doesNotMatch(scrubbedUrl, /linkedin\.com/i);
    assert.doesNotMatch(scrubbedUrl, /9876543210/);

    // Avoid scrubbing common tech words when used as a name token.
    const commonWord = scrubMarketText('Cloud specialist working on Cloud migrations', 'Rahul Cloud', 'Rahul C.');
    assert.match(commonWord, /Cloud specialist/);
  });

  it('projects Market view strictly fail-closed and never leaks raw image/PDF or internal contacts', () => {
    const masked = maskCandidateForMarket(sampleCandidate, DEFAULT_MASK_POLICY);
    // Original candidate must remain unmutated.
    assert.equal(sampleCandidate.name, 'Aarav Sharma');
    assert.equal(sampleCandidate.contactPhone, '+91 9876543210');

    assert.equal(masked._isMasked, true);
    assert.equal(masked.name, 'Aarav');
    assert.equal(masked.salaryRange, '');
    assert.equal(masked.contactPhone, '');
    assert.equal(masked.contactEmail, '');
    assert.equal(masked.linkedinUrl, '');
    assert.equal(masked.keyProject.clientLocation, '');
    assert.equal(masked.cvImageUrl, null);
    assert.equal(masked.cvPdfUrl, null);
    assert.equal(masked.cvPdfFilename, 'EMP-101-EdgeExa-Profile.pdf');
    assert.doesNotMatch(masked.keyProject.implementations, /Sharma|aarav@example\.com|9876543210/i);
    assert.doesNotMatch(masked.businessOutcomes[0].description, /github\.com/i);

    // Custom masked CV upload uses safe renamed filename when hideOriginalFilename is true.
    const withCustomMasked = maskCandidateForMarket(
      {
        ...sampleCandidate,
        maskedCvPdfUrl: 'https://res.cloudinary.com/demo/raw/upload/Aarav_Sharma_Masked.pdf',
        maskedCvPdfFilename: 'Aarav_Sharma_Masked.pdf',
      },
      DEFAULT_MASK_POLICY,
    );
    assert.equal(
      withCustomMasked.cvPdfUrl,
      'https://res.cloudinary.com/demo/raw/upload/Aarav_Sharma_Masked.pdf',
    );
    assert.equal(withCustomMasked.cvPdfFilename, 'EMP-101-EdgeExa-Profile.pdf');
    assert.equal(
      getSafeMaskedFilename(
        { candidateId: 'EMP-101', maskedCvPdfFilename: 'Custom_Market.pdf' },
        { ...DEFAULT_MASK_POLICY, hideOriginalFilename: false },
      ),
      'Custom_Market.pdf',
    );

    // Policy toggles allow showing location/salary when Admin explicitly disables hiding.
    const relaxed = maskCandidateForMarket(sampleCandidate, {
      ...DEFAULT_MASK_POLICY,
      nameMode: 'FIRST_ONLY',
      hideLocation: true,
      hideWorkShift: true,
      hideSalaryRange: false,
      hideClientLocation: false,
    });
    assert.equal(relaxed.name, 'Aarav');
    assert.equal(relaxed.location, 'Available on request');
    assert.equal(relaxed.workShift, 'Flexible');
    assert.equal(relaxed.salaryRange, '₹22–28 LPA');
    assert.equal(relaxed.keyProject.clientLocation, 'New York, USA');
  });

  it('generates a valid EdgeExa-branded zero-PII Masked PDF and hides all PII in parsed text', async () => {
    const pdfBuf = await renderCandidateMaskedPdfBuffer(sampleCandidate, {
      policy: DEFAULT_MASK_POLICY,
    });
    assert.ok(Buffer.isBuffer(pdfBuf) && pdfBuf.length > 1000);
    assert.equal(isPdfBuffer(pdfBuf), true);

    const parsed = await extractText(new Uint8Array(pdfBuf), { mergePages: true });
    const text = String(parsed.text || '');

    assert.match(text, /EMP-101/);
    assert.match(text, /Aarav/);
    assert.match(text, /ITSM/);
    assert.match(text, /CSA/);
    assert.match(text, /MASKED MARKET PROFILE/i);

    assert.doesNotMatch(text, /Sharma/i);
    assert.doesNotMatch(text, /Aarav S\./i);
    assert.doesNotMatch(text, /9876543210/);
    assert.doesNotMatch(text, /aarav\.sharma@personal\.com/i);
    assert.doesNotMatch(text, /linkedin\.com/i);
    assert.doesNotMatch(text, /github\.com/i);
    assert.doesNotMatch(text, /22–28|22-28/);
    assert.doesNotMatch(text, /New York/i);
  });

  it('formats masked outbound email cleanly and validates policy & Mongoose schemas', () => {
    const masked = maskCandidateForMarket(sampleCandidate, DEFAULT_MASK_POLICY);
    const email = buildCandidateEmailContent({ candidates: [masked] });
    assert.match(email.text, /Aarav/);
    assert.match(email.text, /EMP-101-EdgeExa-Profile\.pdf/);
    assert.doesNotMatch(email.text, /Sharma|Aarav S\.|9876543210|Aarav_Sharma_Original\.pdf|22–28/i);
    assert.doesNotMatch(email.html, /raw-screenshot\.png|Aarav_Sharma_Original\.pdf|Sharma/i);

    assert.equal(marketMaskPolicySchema.parse({}).nameMode, 'FIRST_ONLY');
    assert.equal(marketMaskPolicySchema.parse({}).hideContactInfo, true);
    assert.ok(Candidate.schema.path('contactPhone'));
    assert.ok(Candidate.schema.path('contactEmail'));
    assert.ok(Candidate.schema.path('linkedinUrl'));
    assert.ok(Candidate.schema.path('maskedCvPdfUrl'));
    assert.ok(Settings.schema.path('marketMaskPolicy'));
  });
});
