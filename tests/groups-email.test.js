import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeReplyDelayMs, handleBotMessage } from '../src/bot/flow.js';
import { extractEmail, stripMentionIds } from '../src/bot/parser.js';
import { renderCandidateListPng } from '../src/services/listImage.js';
import {
  buildCandidateEmailContent,
  isValidEmail,
  sanitizeEmailList,
} from '../src/services/mailer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const candidates = JSON.parse(
  await fs.readFile(path.resolve(__dirname, '..', 'candidates.json'), 'utf8'),
);

const groupConfig = {
  rep: {
    name: 'Ananya Sharma',
    role: 'Client Partnerships',
    phone: '+91-9000000000',
    email: 'contact@edgeexa.example',
    hours: 'Mon-Fri',
  },
  wakeWords: ['edgeexa', 'edgexa'],
  showNameInSummary: false,
  maxProfilesPerSearch: 5,
  groupTriggered: true,
  isGroupSession: true,
  groupName: 'Client A Group',
  groupMenuMessage: '',
};

describe('group 2-option flow & post-CV interview email flow', () => {
  it('opens 2-option GROUP_MENU when triggered in an enabled group', () => {
    const res = handleBotMessage({ session: null, text: '@bot', candidates, config: groupConfig });
    assert.equal(res.nextSession.state, 'GROUP_MENU');
    assert.match(res.replies[0].text, /1\. Full List/);
    assert.match(res.replies[0].text, /2\. Specific Profile/);
  });

  it('returns full_list_image when user picks 1 in GROUP_MENU', () => {
    const res = handleBotMessage({
      session: { state: 'GROUP_MENU', requirement: {}, matchedCandidateIds: [] },
      text: '1',
      candidates,
      config: groupConfig,
    });
    assert.equal(res.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(res.replies[0].type, 'full_list_image');
    assert.equal(computeReplyDelayMs(res.replies[0]), 10000);
    assert.deepEqual([...res.nextSession.matchedCandidateIds].sort(), ['EMP-101', 'EMP-102', 'EMP-103']);
  });

  it('does not leak unassigned candidates when group pool is empty or scoped', () => {
    const scopedCandidates = candidates.filter((c) => c.candidateId === 'EMP-101');
    const res = handleBotMessage({
      session: { state: 'GROUP_MENU', requirement: {}, matchedCandidateIds: [] },
      text: 'EMP-103',
      candidates: scopedCandidates,
      config: groupConfig,
    });
    assert.equal(res.lead, null);
    assert.match(res.replies[0].text, /No active profile found for \*EMP-103\*/);

    const emptyRes = handleBotMessage({
      session: { state: 'GROUP_MENU', requirement: {}, matchedCandidateIds: [] },
      text: '1',
      candidates: [],
      config: groupConfig,
    });
    assert.equal(emptyRes.nextSession.state, 'NEW');
    assert.match(emptyRes.replies[0].text, /No active employee profiles/);
  });

  it('captures user-provided interview slot before email and emits emailAction', () => {
    const cvSent = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', requirement: {}, matchedCandidateIds: ['EMP-101', 'EMP-102'] },
      text: 'EMP-102',
      candidates,
      config: groupConfig,
    });
    assert.equal(cvSent.nextSession.state, 'AWAITING_INTERVIEW_PROMPT');
    assert.deepEqual(cvSent.nextSession.selectedCandidateIds, ['EMP-102']);

    const pickedSlots = handleBotMessage({
      session: cvSent.nextSession,
      text: '1',
      candidates,
      config: groupConfig,
    });
    assert.equal(pickedSlots.nextSession.state, 'AWAITING_INTERVIEW_SLOT');
    assert.equal(pickedSlots.nextSession.includeInterviewSlots, true);

    const tooShortSlot = handleBotMessage({
      session: pickedSlots.nextSession,
      text: 'ok',
      candidates,
      config: groupConfig,
    });
    assert.equal(tooShortSlot.nextSession.state, 'AWAITING_INTERVIEW_SLOT');

    // Ensure mentioning an employee ID inside the slot text does not hijack the state
    const enteredSlot = handleBotMessage({
      session: pickedSlots.nextSession,
      text: 'EMP-102 tomorrow 3:00 PM IST',
      candidates,
      config: groupConfig,
    });
    assert.equal(enteredSlot.nextSession.state, 'AWAITING_EMAIL');
    assert.equal(enteredSlot.nextSession.preferredInterviewSlot, 'EMP-102 tomorrow 3:00 PM IST');

    const badEmail = handleBotMessage({
      session: enteredSlot.nextSession,
      text: 'not an email',
      candidates,
      config: groupConfig,
    });
    assert.equal(badEmail.nextSession.state, 'AWAITING_EMAIL');
    assert.equal(badEmail.emailAction, undefined);

    const goodEmail = handleBotMessage({
      session: enteredSlot.nextSession,
      text: 'send it to Hiring.Lead@Acme.com please',
      candidates,
      config: groupConfig,
    });
    assert.equal(goodEmail.nextSession.state, 'NEW');
    assert.equal(goodEmail.emailAction.to, 'hiring.lead@acme.com');
    assert.equal(goodEmail.emailAction.includeInterviewSlots, true);
    assert.equal(goodEmail.emailAction.preferredInterviewSlot, 'EMP-102 tomorrow 3:00 PM IST');
    assert.deepEqual(goodEmail.emailAction.candidateIds, ['EMP-102']);
  });

  it('supports CV-only email and declining interview prompt', () => {
    const cvOnly = handleBotMessage({
      session: {
        state: 'AWAITING_INTERVIEW_PROMPT',
        requirement: {},
        matchedCandidateIds: ['EMP-101'],
        selectedCandidateIds: ['EMP-101'],
      },
      text: '2',
      candidates,
      config: groupConfig,
    });
    assert.equal(cvOnly.nextSession.state, 'AWAITING_EMAIL');
    assert.equal(cvOnly.nextSession.includeInterviewSlots, false);

    const declined = handleBotMessage({
      session: {
        state: 'AWAITING_INTERVIEW_PROMPT',
        requirement: {},
        matchedCandidateIds: ['EMP-101'],
        selectedCandidateIds: ['EMP-101'],
      },
      text: '3',
      candidates,
      config: groupConfig,
    });
    assert.equal(declined.nextSession.state, 'NEW');
    assert.match(declined.replies[0].text, /Thank you for connecting with EdgeExa/i);
  });
});

describe('email parser & mailer helpers', () => {
  it('strips bot @mention numeric tags without corrupting queries or emails', () => {
    assert.equal(stripMentionIds('@919876543210', ['919876543210']), '');
    assert.equal(stripMentionIds('@919876543210 itsm 5+ yrs', ['919876543210']), 'itsm 5+ yrs');
    assert.equal(stripMentionIds('@919876543210, emp-103', ['919876543210']), 'emp-103');
    assert.equal(stripMentionIds('mail me at hr@919876543210.com', ['919876543210']), 'mail me at hr@919876543210.com');
  });

  it('validates and sanitizes emails cleanly', () => {
    assert.equal(extractEmail('please send to HR.Team@Example.org'), 'hr.team@example.org');
    assert.equal(isValidEmail('bad\r\n@example.com'), false);
    assert.deepEqual(
      sanitizeEmailList([' A@B.com ', 'a@b.com', 'invalid', 'c@d.co']),
      ['a@b.com', 'c@d.co'],
    );
  });

  it('escapes HTML and includes interview slots only when requested', () => {
    const xssCandidate = {
      ...candidates[0],
      name: '<script>alert(1)</script>',
      summary: '5+ yrs & "AI"',
    };
    const withSlots = buildCandidateEmailContent({
      candidates: [xssCandidate],
      groupName: 'Client <b>A</b>',
      includeInterviewSlots: true,
      preferredInterviewSlot: 'Friday 11 AM IST <script>x</script>',
    });
    assert.doesNotMatch(withSlots.html, /<script>/);
    assert.match(withSlots.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(withSlots.html, /Requested Interview Slot/);
    assert.match(withSlots.html, /Friday 11 AM IST/);

    const withoutSlots = buildCandidateEmailContent({
      candidates: [candidates[0]],
      includeInterviewSlots: false,
    });
    assert.doesNotMatch(withoutSlots.html, /Requested Interview Slot/);
  });
});

describe('renderCandidateListPng', () => {
  it('generates a valid PNG buffer for candidate rows and escapes XML safely', () => {
    const png = renderCandidateListPng(
      [
        ...candidates,
        {
          candidateId: 'EMP-999',
          title: 'R&D <Test>',
          modules: ['ITSM & ITOM'],
          serviceNowExperience: '7+ Years',
          active: true,
        },
      ],
      { heading: 'Client A — Available Profiles' },
    );
    assert.ok(Buffer.isBuffer(png));
    assert.ok(png.length > 5000);
    // PNG magic signature: 89 50 4E 47 0D 0A 1A 0A
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  it('handles empty candidate list without crashing', () => {
    const png = renderCandidateListPng([], { heading: 'Empty Group' });
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });
});
