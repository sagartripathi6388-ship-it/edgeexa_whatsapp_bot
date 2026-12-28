import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeReplyDelayMs, handleBotMessage, isSafeHttpsUrl } from '../src/bot/flow.js';
import { matchCandidates } from '../src/bot/matcher.js';
import { extractCandidateIds, matchesWakeWord, parseRequirementInput, stripWakePhrase } from '../src/bot/parser.js';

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
  wakeWords: ['edgeexa', 'edgexa'],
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
    assert.equal(parseRequirementInput('looking for role'), null);
    // Standalone platform names now validly filter across ServiceNow / Ivanti
    assert.equal(parseRequirementInput('looking for servicenow role').platform, 'ServiceNow');
  });

  it('preserves multi-word module names when stripping noise words', () => {
    const req = parseRequirementInput('I need ServiceNow Now Assist, 5+ yrs');
    assert.deepEqual(req.modules, ['Now Assist']);
    assert.equal(req.experienceMin, 5);
  });

  it('matches wake-up words cleanly with word boundaries', () => {
    assert.equal(matchesWakeWord('hi edgeexa', ['edgeexa', 'edgexa']), true);
    assert.equal(matchesWakeWord('hi edgexa!', ['edgeexa', 'edgexa']), true);
    assert.equal(matchesWakeWord('EDGEEXA emp-103', ['edgeexa', 'edgexa']), true);
    assert.equal(matchesWakeWord('hello myedgeexa', ['edgeexa', 'edgexa']), false);
    assert.equal(matchesWakeWord('bhai kahan ho', ['edgeexa', 'edgexa']), false);
  });

  it('strips leading greeting + wake word and extracts natural single-line requirements', () => {
    const stripped = stripWakePhrase(
      'hi edgexa i need employee details for itsm 5+ years experence',
      ['edgeexa', 'edgexa'],
    );
    assert.equal(stripped, 'i need employee details for itsm 5+ years experence');

    const req = parseRequirementInput(stripped, {
      knownModules: ['ITSM', 'IRM', 'GRC', 'Now Assist'],
      knownOnly: true,
    });
    assert.deepEqual(req.modules, ['ITSM']);
    assert.equal(req.experienceMin, 5);
    assert.equal(req.experienceMax, null);

    // Casual greeting after wake word should not trigger a garbage search.
    assert.equal(
      parseRequirementInput('i have a question', { knownModules: ['ITSM'], knownOnly: true }),
      null,
    );
  });

  it('extracts and normalizes unique employee IDs without false positives', () => {
    assert.deepEqual(extractCandidateIds('1 emp-101, EMP-103, emp-101'), ['EMP-101', 'EMP-103']);
    assert.deepEqual(extractCandidateIds('emp 103'), ['EMP-103']);
    assert.deepEqual(extractCandidateIds('EMP103'), ['EMP-103']);
    assert.deepEqual(extractCandidateIds('EMP–103'), ['EMP-103']);
    assert.deepEqual(extractCandidateIds('emp is great employee empty'), []);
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
  it('returns 5s for short text responses and 8s for long text or image responses', () => {
    assert.equal(computeReplyDelayMs({ type: 'text', text: 'Hi, how can we help?' }), 5000);
    assert.equal(computeReplyDelayMs({ type: 'text', text: 'x'.repeat(249) }), 5000);
    assert.equal(computeReplyDelayMs({ type: 'text', text: 'x'.repeat(250) }), 8000);
    assert.equal(
      computeReplyDelayMs({ type: 'image', candidateId: 'EMP-101', url: 'https://example.com/a.jpg' }),
      8000,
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
  it('silently ignores messages without wake-up word when no session is active', () => {
    for (const msg of ['hi', 'hello', 'ok', 'bhai kahan ho', 'EMP-103']) {
      const res = handleBotMessage({ session: null, text: msg, candidates: withUrls, config: botConfig });
      assert.equal(res.ignore, true);
      assert.equal(res.replies.length, 0);
      assert.equal(res.lead, null);
    }
  });

  it('opens main menu for bare wake-up word (both spellings) and casual wake phrase', () => {
    for (const msg of ['edgeexa', 'hi edgeexa', 'hi edgexa', 'hi edgeexa i have a question']) {
      const res = handleBotMessage({ session: null, text: msg, candidates: withUrls, config: botConfig });
      assert.equal(res.ignore, undefined);
      assert.equal(res.nextSession.state, 'MAIN_MENU');
      assert.match(res.replies[0].text, /Explore Bench Profiles/);
    }
  });

  it('supports single-line wake-up + natural requirement search', () => {
    const res = handleBotMessage({
      session: null,
      text: 'hi edgexa i need employee details for itsm 5+ years experence',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(res.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(res.replies[0].type, 'full_list_image');
    assert.deepEqual([...res.nextSession.matchedCandidateIds].sort(), ['EMP-101', 'EMP-102', 'EMP-103']);
    assert.equal(res.replies[0].caption, undefined);
    assert.equal(res.replies[1].type, 'text');
    assert.match(res.replies[1].text, /current bench snapshot of available \*ServiceNow\* professionals/i);
  });

  it('supports single-line wake-up + EMP-103 lookup', () => {
    const res = handleBotMessage({
      session: null,
      text: 'edgeexa emp-103',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(res.nextSession.state, 'AWAITING_INTERVIEW_PROMPT');
    assert.equal(res.replies[0].type, 'image');
    assert.equal(res.replies[0].caption, undefined);
    assert.equal(res.replies[0].candidateId, 'EMP-103');
    assert.match(res.replies[1].text, /Nikita Singh/);
    assert.match(res.replies[res.replies.length - 1].text, /Schedule an Interview/i);
    assert.equal(res.lead.type, 'CV_REQUEST');
  });

  it('walks Explore Profiles -> Request CV with Cloudinary image delivery', () => {
    const s1 = handleBotMessage({ session: null, text: 'hi edgeexa', candidates: withUrls, config: botConfig });
    assert.equal(s1.nextSession.state, 'MAIN_MENU');
    assert.match(s1.replies[0].text, /Explore Bench Profiles/);

    const s2 = handleBotMessage({ session: s1.nextSession, text: '1', candidates: withUrls, config: botConfig });
    assert.equal(s2.nextSession.state, 'AWAITING_REQUIREMENT');

    const s3 = handleBotMessage({
      session: s2.nextSession,
      text: 'Modules: ITSM, Now Assist\nExperience: 5-7 years\nRole: Specialist',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(s3.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(s3.replies[0].type, 'full_list_image');
    assert.ok(s3.nextSession.matchedCandidateIds.includes('EMP-101'));
    assert.ok(s3.replies[0].candidateIds.includes('EMP-101'));
    assert.equal(s3.replies[0].caption, undefined);
    assert.doesNotMatch(s3.replies[1].text, /Narendra Reddy/);

    const s4 = handleBotMessage({
      session: s3.nextSession,
      text: '1 EMP-101',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(s4.nextSession.state, 'AWAITING_INTERVIEW_PROMPT');
    assert.equal(s4.replies[0].type, 'image');
    assert.equal(s4.replies[0].candidateId, 'EMP-101');
    assert.equal(s4.lead.type, 'CV_REQUEST');
    assert.deepEqual(s4.lead.candidateIds, ['EMP-101']);
  });

  it('sends active employee data directly when user sends EMP-103 in any non-support state', () => {
    const fromNextAction = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', requirement: {}, matchedCandidateIds: ['EMP-101'] },
      text: 'EMP-103',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(fromNextAction.nextSession.state, 'AWAITING_INTERVIEW_PROMPT');
    assert.equal(fromNextAction.replies[0].type, 'image');
    assert.equal(fromNextAction.replies[0].caption, undefined);
    assert.equal(fromNextAction.replies[0].candidateId, 'EMP-103');
    assert.match(fromNextAction.replies[1].text, /Nikita Singh/);
    assert.equal(fromNextAction.lead.type, 'CV_REQUEST');
    assert.deepEqual(fromNextAction.lead.candidateIds, ['EMP-103']);

    const fromNew = handleBotMessage({
      session: { state: 'MAIN_MENU', requirement: {}, matchedCandidateIds: [] },
      text: 'please send emp 103 details',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(fromNew.replies[0].type, 'image');
    assert.equal(fromNew.replies[0].caption, undefined);
    assert.equal(fromNew.replies[0].candidateId, 'EMP-103');
    assert.ok(fromNew.replies[1].text.length <= 1000);
  });

  it('rejects nonexistent or inactive employee IDs cleanly', () => {
    const missing = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', requirement: {}, matchedCandidateIds: ['EMP-101'] },
      text: 'EMP-999',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(missing.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(missing.lead, null);
    assert.match(missing.replies[0].text, /couldn't find an active profile for \*EMP-999\*/i);

    const inactiveList = withUrls.map((c) => (c.candidateId === 'EMP-103' ? { ...c, active: false } : c));
    const inactive = handleBotMessage({
      session: { state: 'MAIN_MENU', requirement: {}, matchedCandidateIds: [] },
      text: 'EMP-103',
      candidates: inactiveList,
      config: botConfig,
    });
    assert.equal(inactive.lead, null);
    assert.match(inactive.replies[0].text, /couldn't find an active profile/i);
  });

  it('does not hijack support queries that mention an employee ID', () => {
    const res = handleBotMessage({
      session: { state: 'AWAITING_SUPPORT_QUERY', requirement: {}, matchedCandidateIds: [] },
      text: 'When is EMP-103 available for a call?',
      candidates: withUrls,
      config: botConfig,
    });
    assert.equal(res.lead.type, 'HELP_SUPPORT');
    assert.match(res.lead.queryText, /EMP-103/);
  });

  it('falls back to auto-generated snapshot PNG when cvImageUrl is missing', () => {
    const withoutUrls = sampleCandidates.map((c) => ({ ...c, cvImageUrl: null }));
    const res = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', requirement: {}, matchedCandidateIds: ['EMP-101'] },
      text: '1',
      candidates: withoutUrls,
      config: botConfig,
    });
    assert.equal(res.replies.some((r) => r.type === 'image'), false);
    assert.equal(res.replies[0].type, 'generated_snapshot');
    assert.equal(res.replies[0].candidateId, 'EMP-101');
    assert.equal(computeReplyDelayMs(res.replies[0]), 8000);
    assert.match(res.replies[1].text, /EMP-101/);
    assert.match(res.replies[res.replies.length - 1].text, /Profile Snapshot.*shared for \*EMP-101\*/i);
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
    assert.match(s2.replies[0].text, /representative will reach out to you shortly/i);
    assert.match(s2.replies[0].text, /Send \*edgeexa\*/i);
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
