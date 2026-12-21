import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeReplyDelayMs, handleBotMessage, isSafeHttpsUrl } from '../src/bot/flow.js';
import { matchCandidates } from '../src/bot/matcher.js';
import { extractCandidateIds, parseRequirementInput } from '../src/bot/parser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sampleCandidates = JSON.parse(
  await fs.readFile(path.resolve(__dirname, '..', 'candidates.json'), 'utf8'),
);

const withUrls = sampleCandidates.map((c) => ({
  ...c,
  cvImageUrl: `https://res.cloudinary.com/demo/image/upload/${c.candidateId.toLowerCase()}.jpg`,
}));

const botConfig = {
  rep: {
    name: 'Ananya Sharma',
    role: 'Client Partnerships',
    phone: '+91-9000000000',
    email: 'contact@edgeexa.example',
    hours: 'Mon-Fri, 9:30 AM - 6:30 PM IST',
  },
  showNameInSummary: false,
  maxProfilesPerSearch: 5,
};

describe('parser', () => {
  it('parses structured multi-line requirements', () => {
    const req = parseRequirementInput('Modules: ITSM, IRM\nExperience: 5-7 years\nRole: Developer');
    assert.deepEqual(req.modules, ['ITSM', 'IRM']);
    assert.equal(req.experienceMin, 5);
    assert.equal(req.experienceMax, 7);
    assert.equal(req.role, 'Developer');
  });

  it('parses single-line freeform requirements', () => {
    const req = parseRequirementInput('ITSM, Now Assist, 5+ yrs, specialist');
    assert.deepEqual(req.modules, ['ITSM', 'Now Assist']);
    assert.equal(req.experienceMin, 5);
    assert.equal(req.experienceMax, null);
    assert.equal(req.role, 'specialist');
  });

  it('returns null for empty or noise-only input', () => {
    assert.equal(parseRequirementInput('   '), null);
    assert.equal(parseRequirementInput('need modules'), null);
    assert.equal(parseRequirementInput('looking for servicenow role'), null);
  });

  it('preserves multi-word module names when stripping noise words', () => {
    const req = parseRequirementInput('I need ServiceNow Now Assist, 5+ yrs');
    assert.deepEqual(req.modules, ['Now Assist']);
    assert.equal(req.experienceMin, 5);
  });

  it('extracts unique employee IDs', () => {
    assert.deepEqual(extractCandidateIds('1 emp-101, EMP-103, emp-101'), ['EMP-101', 'EMP-103']);
  });
});

describe('matcher', () => {
  it('matches exact ITSM + IRM within 5-7 years', () => {
    const matches = matchCandidates(withUrls, {
      modules: ['ITSM', 'IRM'],
      experienceMin: 5,
      experienceMax: 7,
      role: '',
    });
    assert.equal(matches[0].candidate.candidateId, 'EMP-102');
    assert.equal(matches[0].matchType, 'EXACT');
    // EMP-103 is 9+ yrs so excluded by max=7; EMP-101 is partial ITSM match.
    assert.equal(
      matches.some((m) => m.candidate.candidateId === 'EMP-103'),
      false,
    );
  });

  it('falls back to certification match for ITAM (CIS-SAM)', () => {
    const matches = matchCandidates(withUrls, {
      modules: ['ITAM'],
      experienceMin: 5,
      experienceMax: 7,
      role: '',
    });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].candidate.candidateId, 'EMP-102');
    assert.equal(matches[0].matchType, 'RELATED_CERT');
  });

  it('excludes inactive candidates', () => {
    const inactive = withUrls.map((c) => ({ ...c, active: false }));
    const matches = matchCandidates(inactive, { modules: ['ITSM'], experienceMin: 5, experienceMax: null, role: '' });
    assert.equal(matches.length, 0);
  });
});

describe('computeReplyDelayMs', () => {
  it('returns 5s for short text responses and 10s for long text or image responses', () => {
    assert.equal(computeReplyDelayMs({ type: 'text', text: 'Hi, how can we help?' }), 5000);
    assert.equal(computeReplyDelayMs({ type: 'text', text: 'x'.repeat(249) }), 5000);
    assert.equal(computeReplyDelayMs({ type: 'text', text: 'x'.repeat(250) }), 10000);
    assert.equal(
      computeReplyDelayMs({ type: 'image', candidateId: 'EMP-101', url: 'https://example.com/a.jpg' }),
      10000,
    );
  });
});

describe('isSafeHttpsUrl', () => {
  it('accepts public HTTPS URLs and rejects unsafe or local URLs', () => {
    assert.equal(isSafeHttpsUrl('https://res.cloudinary.com/abc/image/upload/x.jpg'), true);
    assert.equal(isSafeHttpsUrl('http://res.cloudinary.com/abc/image/upload/x.jpg'), false);
    assert.equal(isSafeHttpsUrl('https://localhost/cv.jpg'), false);
    assert.equal(isSafeHttpsUrl('https://127.0.0.1/cv.jpg'), false);
    assert.equal(isSafeHttpsUrl(null), false);
    assert.equal(isSafeHttpsUrl('not-a-url'), false);
  });
});

describe('flowchart state machine', () => {
  it('walks Explore Profiles -> Request CV with Cloudinary image delivery', () => {
    const s1 = handleBotMessage({ session: null, text: 'Hi', candidates: withUrls, config: botConfig });
    assert.equal(s1.nextSession.state, 'MAIN_MENU');
    assert.match(s1.replies[0].text, /Explore Profiles/);

    const s2 = handleBotMessage({ session: s1.nextSession, text: '1', candidates: withUrls, config: botConfig });
    assert.equal(s2.nextSession.state, 'AWAITING_REQUIREMENT');

    const s3 = handleBotMessage({
      session: s2.nextSession,
      text: 'Modules: ITSM, Now Assist\nExperience: 5-7 years\nRole: Specialist',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(s3.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.ok(s3.nextSession.matchedCandidateIds.includes('EMP-101'));
    // Privacy check: name hidden by default in Step 5 summary
    assert.doesNotMatch(s3.replies[0].text, /Narendra Reddy/);

    const s4 = handleBotMessage({
      session: s3.nextSession,
      text: '1 EMP-101',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(s4.nextSession.state, 'NEW');
    assert.equal(s4.replies[0].type, 'image');
    assert.equal(s4.replies[0].candidateId, 'EMP-101');
    assert.equal(s4.lead.type, 'CV_REQUEST');
    assert.deepEqual(s4.lead.candidateIds, ['EMP-101']);
  });

  it('prevents requesting unshown candidate IDs outside matched list', () => {
    const res = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', requirement: {}, matchedCandidateIds: ['EMP-101'] },
      text: '1 EMP-103',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(res.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(res.lead, null);
    assert.match(res.replies[0].text, /EMP-101/);
  });

  it('falls back cleanly when cvImageUrl is missing', () => {
    const withoutUrls = sampleCandidates.map((c) => ({ ...c, cvImageUrl: null }));
    const res = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', requirement: {}, matchedCandidateIds: ['EMP-101'] },
      text: '1',
      candidates: withoutUrls,
      config: botConfig,
    });
    assert.equal(res.replies.some((r) => r.type === 'image'), false);
    assert.match(res.replies[0].text, /representative will share the CV/i);
    assert.equal(res.lead.type, 'CV_REQUEST');
  });

  it('handles Contact Us branch and logs lead', () => {
    const res = handleBotMessage({
      session: { state: 'MAIN_MENU', requirement: {}, matchedCandidateIds: [] },
      text: '2',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(res.nextSession.state, 'NEW');
    assert.equal(res.lead.type, 'CONTACT_US');
    assert.match(res.replies[0].text, /Ananya Sharma/);
  });

  it('handles Help & Support branch and captures query', () => {
    const s1 = handleBotMessage({
      session: { state: 'MAIN_MENU', requirement: {}, matchedCandidateIds: [] },
      text: '3',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(s1.nextSession.state, 'AWAITING_SUPPORT_QUERY');

    const s2 = handleBotMessage({
      session: s1.nextSession,
      text: 'Do you support contract-to-hire for Europe?',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(s2.nextSession.state, 'NEW');
    assert.equal(s2.lead.type, 'HELP_SUPPORT');
    assert.equal(s2.lead.queryText, 'Do you support contract-to-hire for Europe?');
    assert.match(s2.replies[0].text, /executive will connect with you shortly over a call/i);
  });

  it('handles no-match search cleanly and offers Need Assistance', () => {
    const s1 = handleBotMessage({
      session: { state: 'AWAITING_REQUIREMENT', requirement: {}, matchedCandidateIds: [] },
      text: 'Modules: SAP HANA\nExperience: 12+ years',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(s1.nextSession.state, 'AWAITING_NO_MATCH_ACTION');
    assert.equal(s1.lead.type, 'NO_MATCH_REQUIREMENT');

    const s2 = handleBotMessage({
      session: s1.nextSession,
      text: '2',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(s2.nextSession.state, 'NEW');
    assert.equal(s2.lead.type, 'NEED_ASSISTANCE');
  });
});
