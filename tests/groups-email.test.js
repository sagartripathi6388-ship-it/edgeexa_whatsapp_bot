import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeReplyDelayMs, computeSessionExpiresAt, handleBotMessage, isSafeHttpsUrl } from '../src/bot/flow.js';
import { matchCandidates } from '../src/bot/matcher.js';
import {
  extractCandidateIds,
  extractEmail,
  extractEmails,
  parseExtendCommand,
  parseInterviewSlots,
  parseRequirementInput,
  stripMentionIds,
  validateInterviewSlots,
} from '../src/bot/parser.js';
import {
  buildGroupMention,
  extractIncomingText,
  formatClientEmailConfirmation,
  hasOtherMemberMention,
  isBotInResolvedMentions,
  isCrossReplyToOtherMember,
  isLikelyGroupChatter,
  resolveMentionedJids,
} from '../src/bot/whatsapp.js';
import { loadEnv } from '../src/config/env.js';
import { Lead } from '../src/models/Lead.js';
import { isPdfBuffer } from '../src/routes/candidates.js';
import {
  computeSnapshotPageInfo,
  renderCandidateListPng,
  SNAPSHOT_PAGE_SIZE,
  wrapTextLines,
} from '../src/services/listImage.js';
import {
  buildCandidateEmailContent,
  buildRequirementEmailContent,
  isValidEmail,
  resolveEmailRecipients,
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
  it('opens dynamic 2-option GROUP_MENU with ServiceNow / Ivanti platform label', () => {
    const res = handleBotMessage({ session: null, text: '@bot', candidates, config: groupConfig });
    assert.equal(res.nextSession.state, 'GROUP_MENU');
    assert.match(res.replies[0].text, /1\. 📋 \*List All Bench Profiles\*/);
    assert.match(res.replies[0].text, /2\. 🎯 \*List Specific Profiles\* _\(filter by modules, experience, or role\)_/);
    assert.equal(res.replies[0].buttons[0].text, '📋 List All Bench Profiles');
    assert.equal(res.replies[0].buttons[1].text, '🎯 List Specific Profiles');
    assert.doesNotMatch(res.replies[0].body, /Available:/i);

    const mixed = [
      ...candidates,
      { candidateId: 'EMP-201', name: 'Ivanti Dev', platform: 'Ivanti', modules: ['ITSM'], experienceYearsMin: 6, active: true },
    ];
    const mixedRes = handleBotMessage({ session: null, text: '@bot', candidates: mixed, config: groupConfig });
    assert.match(mixedRes.replies[0].text, /1\. 📋 \*List All Bench Profiles\*/);
    assert.doesNotMatch(mixedRes.replies[0].body, /Available:/i);
  });

  it('shows short ID examples in snapshot caption and accepts bare numeric IDs safely', () => {
    const listRes = handleBotMessage({
      session: { state: 'GROUP_MENU', requirement: {}, matchedCandidateIds: [] },
      text: '1',
      candidates,
      config: groupConfig,
    });
    assert.equal(listRes.replies[0].type, 'full_list_image');
    assert.equal(listRes.replies[0].caption, undefined);
    assert.equal(listRes.replies[1].type, 'reply_buttons');
    assert.match(listRes.replies[1].text, /available \*ServiceNow\* profiles/i);
    assert.doesNotMatch(listRes.replies[1].text, /\(Test Group\)/);
    assert.match(listRes.replies[1].text, /e\.g\. \*101\* or \*101, 102\*/);
    assert.match(listRes.replies[1].text, /• Reply \*all\* to view all \d+ Profiles$/m);

    const single = handleBotMessage({
      session: listRes.nextSession,
      text: '101',
      candidates,
      config: groupConfig,
    });
    assert.deepEqual(single.nextSession.selectedCandidateIds, ['EMP-101']);

    const pair = handleBotMessage({
      session: listRes.nextSession,
      text: '101, 102',
      candidates,
      config: groupConfig,
    });
    assert.deepEqual(pair.nextSession.selectedCandidateIds, ['EMP-101', 'EMP-102']);

    const target = handleBotMessage({
      session: {
        ...pair.nextSession,
        state: 'AWAITING_INTERVIEW_TARGET',
        includeInterviewSlots: true,
      },
      text: '102',
      candidates,
      config: groupConfig,
    });
    assert.deepEqual(target.nextSession.emailTargetIds, ['EMP-102']);
    assert.equal(target.nextSession.state, 'AWAITING_INTERVIEW_SLOT');

    const wakeShort = handleBotMessage({
      session: null,
      text: 'edgeexa 103',
      candidates,
      config: groupConfig,
    });
    assert.equal(wakeShort.nextSession.state, 'GROUP_MENU');
    assert.equal(wakeShort.lead, null);
    assert.deepEqual(wakeShort.nextSession.selectedCandidateIds, []);
  });

  it('supports backtracking from EMP-103 to EMP-102 and scheduling for all or specific', () => {
    const cv1 = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', requirement: {}, matchedCandidateIds: ['EMP-101', 'EMP-102', 'EMP-103'] },
      text: 'EMP-103',
      candidates,
      config: groupConfig,
    });
    assert.deepEqual(cv1.nextSession.selectedCandidateIds, ['EMP-103']);

    // Directly pick EMP-102 after viewing EMP-103 -> accumulates both
    const cv2 = handleBotMessage({
      session: cv1.nextSession,
      text: 'EMP-102',
      candidates,
      config: groupConfig,
    });
    assert.deepEqual(cv2.nextSession.selectedCandidateIds, ['EMP-103', 'EMP-102']);

    // Back to snapshot list keeps selectedCandidateIds intact
    const back = handleBotMessage({
      session: cv2.nextSession,
      text: '3',
      candidates,
      config: groupConfig,
    });
    assert.equal(back.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(back.replies[0].type, 'full_list_image');
    assert.deepEqual(back.nextSession.selectedCandidateIds, ['EMP-103', 'EMP-102']);

    // Schedule interview with 2 viewed employees -> asks All vs specific
    const targetPrompt = handleBotMessage({
      session: cv2.nextSession,
      text: '1',
      candidates,
      config: groupConfig,
    });
    assert.equal(targetPrompt.nextSession.state, 'AWAITING_INTERVIEW_TARGET');
    assert.match(targetPrompt.replies[0].text, /1\. \*All shortlist\* \(EMP-103, EMP-102\)/);

    const pickOne = handleBotMessage({
      session: targetPrompt.nextSession,
      text: 'EMP-102',
      candidates,
      config: groupConfig,
    });
    assert.equal(pickOne.nextSession.state, 'AWAITING_INTERVIEW_SLOT');
    assert.deepEqual(pickOne.nextSession.emailTargetIds, ['EMP-102']);
  });

  it('handles extend 5, extend 10, formatted text, natural phrasings, and close without colliding with menu numbers', () => {
    assert.deepEqual(parseExtendCommand('extend 5'), { action: 'extend', minutes: 5 });
    assert.deepEqual(parseExtendCommand('*extend 5*'), { action: 'extend', minutes: 5 });
    assert.deepEqual(parseExtendCommand('ok, *extend 5* please!'), { action: 'extend', minutes: 5 });
    assert.deepEqual(parseExtendCommand('yes extend 10'), { action: 'extend', minutes: 10 });
    assert.deepEqual(parseExtendCommand('extend 5 👍'), { action: 'extend', minutes: 5 });
    assert.deepEqual(parseExtendCommand('\u200Eextend 5\u200B'), { action: 'extend', minutes: 5 });
    assert.deepEqual(parseExtendCommand('extend for 5 min'), { action: 'extend', minutes: 5 });
    assert.deepEqual(parseExtendCommand('extend by 5 mint'), { action: 'extend', minutes: 5 });
    assert.deepEqual(parseExtendCommand('restore this session for 10 minutes'), { action: 'extend', minutes: 10 });
    assert.deepEqual(parseExtendCommand('extend 15 min'), { action: 'extend', minutes: 15 });
    assert.deepEqual(parseExtendCommand('10 min'), { action: 'extend', minutes: 10 });
    assert.equal(parseExtendCommand('continue'), null);
    assert.equal(parseExtendCommand('stay'), null);
    assert.equal(parseExtendCommand('keep going'), null);
    assert.deepEqual(parseExtendCommand('continue', { allowBareExtendWords: true }), { action: 'extend', minutes: 5 });
    assert.deepEqual(parseExtendCommand('stay', { allowBareExtendWords: true }), { action: 'extend', minutes: 5 });
    assert.deepEqual(parseExtendCommand('keep going', { allowBareExtendWords: true }), { action: 'extend', minutes: 5 });
    assert.deepEqual(parseExtendCommand('close'), { action: 'close' });
    assert.deepEqual(parseExtendCommand('*close*'), { action: 'close' });
    assert.deepEqual(parseExtendCommand('please close'), { action: 'close' });
    assert.equal(stripMentionIds('\u200E@918384868688 extend 5\u200B', ['918384868688']), 'extend 5');
    assert.equal(parseExtendCommand('1'), null);
    assert.equal(parseExtendCommand('2'), null);
    assert.equal(parseExtendCommand('5'), null);
    assert.equal(parseExtendCommand('ok yes please'), null);
    assert.equal(parseExtendCommand('please close my ticket'), null);
    assert.equal(parseExtendCommand('can we extend the contract for 5 months'), null);
    assert.deepEqual(parseExtendCommand('5', { allowBareMinutes: true }), { action: 'extend', minutes: 5 });
    assert.deepEqual(parseExtendCommand('10', { allowBareMinutes: true }), { action: 'extend', minutes: 10 });
    assert.deepEqual(parseExtendCommand('11', { allowBareMinutes: true }), { action: 'extend', minutes: 11 });
    assert.deepEqual(parseExtendCommand('30', { allowBareMinutes: true }), { action: 'extend', minutes: 30 });
    assert.equal(parseExtendCommand('4', { allowBareMinutes: true }), null);
    assert.deepEqual(parseExtendCommand('31', { allowBareMinutes: true }), { action: 'invalid_extend', minutes: 31 });
    assert.deepEqual(parseExtendCommand('extend 4'), { action: 'invalid_extend', minutes: 4 });
    assert.deepEqual(parseExtendCommand('extend 31'), { action: 'invalid_extend', minutes: 31 });
    assert.deepEqual(parseExtendCommand('2 min'), { action: 'invalid_extend', minutes: 2 });
    assert.deepEqual(parseExtendCommand('100 min'), { action: 'invalid_extend', minutes: 100 });
    assert.equal(parseExtendCommand('1', { allowBareMinutes: true }), null);
    const outOfRangeWarn = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', warnedAt: new Date(), matchedCandidateIds: ['EMP-101'], requirement: {} },
      text: '45',
      candidates,
      config: groupConfig,
    });
    assert.equal(outOfRangeWarn.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(outOfRangeWarn.preserveWarning, true);
    assert.equal(outOfRangeWarn.extendSessionMinutes, undefined);
    assert.match(outOfRangeWarn.replies[0].text, /5.*30.*minutes/i);

    const outOfRangeExplicit = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', warnedAt: null, matchedCandidateIds: ['EMP-101'], requirement: {} },
      text: 'extend 31',
      candidates,
      config: groupConfig,
    });
    assert.equal(outOfRangeExplicit.extendSessionMinutes, undefined);
    assert.match(outOfRangeExplicit.replies[0].text, /5.*30.*minutes/i);

    assert.equal(isLikelyGroupChatter('11', 'AWAITING_NEXT_ACTION', { allowBareMinutes: true }), false);
    assert.equal(isLikelyGroupChatter('99', 'AWAITING_NEXT_ACTION', { allowBareMinutes: true }), false);
    assert.match(loadEnv({ NODE_ENV: 'development' }).groupSessionTimeoutMessage, /Tag me in this group/i);
    assert.equal(parseExtendCommand('5 years'), null);
    assert.deepEqual(parseExtendCommand('extend 99 min'), { action: 'invalid_extend', minutes: 99 });
    assert.equal(parseExtendCommand('tomorrow 5pm'), null);

    const ext = handleBotMessage({
      session: { state: 'GROUP_MENU', requirement: {}, matchedCandidateIds: [] },
      text: 'extend 10',
      candidates,
      config: groupConfig,
    });
    assert.equal(ext.extendSessionMinutes, 10);
    assert.equal(ext.nextSession.state, 'GROUP_MENU');

    const wakeExt = handleBotMessage({
      session: {
        state: 'AWAITING_NEXT_ACTION',
        requirement: { modules: ['ITSM'] },
        matchedCandidateIds: ['EMP-101', 'EMP-102'],
      },
      text: 'edgeexa extend 5',
      candidates,
      config: { ...groupConfig, isGroupSession: false },
    });
    assert.equal(wakeExt.extendSessionMinutes, 5);
    assert.equal(wakeExt.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.deepEqual(wakeExt.nextSession.matchedCandidateIds, ['EMP-101', 'EMP-102']);
    assert.match(wakeExt.replies[0].text, /Session extended by 5 minutes/i);
    assert.match(wakeExt.replies[0].text, /available \*ServiceNow\* profiles/i);
    assert.match(wakeExt.replies[0].text, /\*back\* — Back/);

    const supportExt = handleBotMessage({
      session: { state: 'AWAITING_SUPPORT_QUERY', requirement: {}, matchedCandidateIds: [] },
      text: 'extend 5',
      candidates,
      config: groupConfig,
    });
    assert.equal(supportExt.extendSessionMinutes, 5);
    assert.equal(supportExt.nextSession.state, 'AWAITING_SUPPORT_QUERY');
    assert.equal(supportExt.lead, null);

    const supportClose = handleBotMessage({
      session: { state: 'AWAITING_SUPPORT_QUERY', requirement: {}, matchedCandidateIds: [] },
      text: 'close',
      candidates,
      config: groupConfig,
    });
    assert.equal(supportClose.nextSession.state, 'NEW');
    assert.equal(supportClose.lead, null);

    const bareAfterWarn = handleBotMessage({
      session: { state: 'GROUP_MENU', warnedAt: new Date(), requirement: {}, matchedCandidateIds: [] },
      text: '5',
      candidates,
      config: groupConfig,
    });
    assert.equal(bareAfterWarn.extendSessionMinutes, 5);
    assert.equal(bareAfterWarn.nextSession.state, 'GROUP_MENU');

    const bareSupportAfterWarn = handleBotMessage({
      session: { state: 'AWAITING_SUPPORT_QUERY', warnedAt: new Date(), requirement: {}, matchedCandidateIds: [] },
      text: '5',
      candidates,
      config: groupConfig,
    });
    assert.equal(bareSupportAfterWarn.extendSessionMinutes, undefined);
    assert.equal(bareSupportAfterWarn.lead?.type, 'HELP_SUPPORT');

    const closed = handleBotMessage({
      session: { state: 'GROUP_MENU', requirement: {}, matchedCandidateIds: [] },
      text: 'close',
      candidates,
      config: groupConfig,
    });
    assert.equal(closed.nextSession.state, 'NEW');

    assert.deepEqual(parseExtendCommand('abort session'), { action: 'close' });
    const abortedByZero = handleBotMessage({
      session: { state: 'AWAITING_EMAIL', requirement: {}, matchedCandidateIds: ['EMP-101'] },
      text: '0',
      candidates,
      config: groupConfig,
    });
    assert.equal(abortedByZero.nextSession.state, 'NEW');
    assert.match(abortedByZero.replies[0].text, /Thank you for connecting/i);
  });

  it('preserves an active extended session timeout when the user continues chatting', () => {
    const base = Date.UTC(2026, 11, 24, 5, 0, 0);
    const defaultTimeoutMs = 120_000;

    // Extending by 5 min pushes expiry to base + 5m.
    const extended = computeSessionExpiresAt({
      nowMs: base,
      timeoutMs: defaultTimeoutMs,
      extendMinutes: 5,
      existingExpiresAt: new Date(base + 60_000),
    });
    assert.equal(extended.getTime(), base + 5 * 60_000);

    // Replying 30s later must NOT shrink expiry back down to base + 30s + 2m.
    const afterNextReply = computeSessionExpiresAt({
      nowMs: base + 30_000,
      timeoutMs: defaultTimeoutMs,
      existingExpiresAt: extended,
    });
    assert.equal(afterNextReply.getTime(), extended.getTime());

    // Replying with 40s left extends forward by the normal 2m timeout.
    const nearExpiryReply = computeSessionExpiresAt({
      nowMs: base + 4 * 60_000 + 20_000,
      timeoutMs: defaultTimeoutMs,
      existingExpiresAt: extended,
    });
    assert.equal(nearExpiryReply.getTime(), base + 6 * 60_000 + 20_000);
  });

  it('parses Ivanti and ServiceNow platforms cleanly (including ivanty typo)', () => {
    const req = parseRequirementInput('ivanty 5+ years', { knownModules: ['ITSM'], knownOnly: true });
    assert.equal(req.platform, 'Ivanti');
    assert.equal(req.experienceMin, 5);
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
    assert.equal(computeReplyDelayMs(res.replies[0]), 8000);
    assert.deepEqual([...res.nextSession.matchedCandidateIds].sort(), ['EMP-101', 'EMP-102', 'EMP-103']);
  });

  it('does not leak candidates in GROUP_MENU or when group pool is empty or scoped', () => {
    const scopedCandidates = candidates.filter((c) => c.candidateId === 'EMP-101');
    const menuBare = handleBotMessage({
      session: { state: 'GROUP_MENU', requirement: {}, matchedCandidateIds: [] },
      text: '103',
      candidates,
      config: groupConfig,
    });
    assert.equal(menuBare.nextSession.state, 'GROUP_MENU');
    assert.equal(menuBare.lead, null);
    assert.match(menuBare.replies[0].text, /choose option \*1\* or \*2\* first/i);

    const res = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', requirement: {}, matchedCandidateIds: ['EMP-101'] },
      text: 'EMP-103',
      candidates: scopedCandidates,
      config: groupConfig,
    });
    assert.equal(res.lead, null);
    assert.match(res.replies[0].text, /couldn't find an active profile for \*EMP-103\*/i);

    const emptyRes = handleBotMessage({
      session: { state: 'GROUP_MENU', requirement: {}, matchedCandidateIds: [] },
      text: '1',
      candidates: [],
      config: groupConfig,
    });
    assert.equal(emptyRes.nextSession.state, 'NEW');
    assert.match(emptyRes.replies[0].text, /no active profiles assigned/i);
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

    // Only 1 slot must be rejected (minimum 2 required).
    const onlyOneSlot = handleBotMessage({
      session: pickedSlots.nextSession,
      text: 'Tomorrow 3:00 PM IST',
      candidates,
      config: groupConfig,
    });
    assert.equal(onlyOneSlot.nextSession.state, 'AWAITING_INTERVIEW_SLOT');
    assert.match(onlyOneSlot.replies[0].text, /at least \*2 preferred interview slots\*/i);

    // Ensure mentioning an employee ID inside 2 slots does not hijack the state
    // (use deterministic nowMs before 26 Dec so this test never rots with the calendar)
    const enteredSlots = handleBotMessage({
      session: pickedSlots.nextSession,
      text: '1. EMP-102 tomorrow 3:00 PM IST\n2. 26 Dec, 11:00 AM IST',
      candidates,
      config: { ...groupConfig, nowMs: Date.parse('2026-12-24T06:00:00Z') },
    });
    assert.equal(enteredSlots.nextSession.state, 'AWAITING_CALENDAR_INVITE');
    assert.match(enteredSlots.nextSession.preferredInterviewSlot, /EMP-102 tomorrow 3:00 PM IST/);
    assert.match(enteredSlots.nextSession.preferredInterviewSlot, /26 Dec, 11:00 AM IST/);

    const badCal = handleBotMessage({
      session: enteredSlots.nextSession,
      text: 'maybe',
      candidates,
      config: groupConfig,
    });
    assert.equal(badCal.nextSession.state, 'AWAITING_CALENDAR_INVITE');

    const calYes = handleBotMessage({
      session: enteredSlots.nextSession,
      text: '1',
      candidates,
      config: groupConfig,
    });
    assert.equal(calYes.nextSession.state, 'AWAITING_EMAIL');
    assert.equal(calYes.nextSession.wantsCalendarInvite, true);

    const badEmail = handleBotMessage({
      session: calYes.nextSession,
      text: 'not an email',
      candidates,
      config: groupConfig,
    });
    assert.equal(badEmail.nextSession.state, 'AWAITING_EMAIL');
    assert.equal(badEmail.emailAction, undefined);

    const goodEmail = handleBotMessage({
      session: calYes.nextSession,
      text: 'send it to Hiring.Lead@Acme.com please',
      candidates,
      config: groupConfig,
    });
    assert.equal(goodEmail.nextSession.state, 'AWAITING_EXTRA_EMAILS');
    assert.equal(goodEmail.nextSession.savedEmail, 'hiring.lead@acme.com');
    assert.match(goodEmail.replies[0].text, /Or reply \*no\*/);
    assert.doesNotMatch(goodEmail.replies[0].text, /skip/i);

    const notesStep = handleBotMessage({
      session: goodEmail.nextSession,
      text: 'cto@acme.com, hr@acme.com',
      candidates,
      config: groupConfig,
    });
    assert.equal(notesStep.nextSession.state, 'AWAITING_SPECIFIC_INSTRUCTIONS');
    assert.equal(notesStep.emailAction, undefined);

    const finalStep = handleBotMessage({
      session: notesStep.nextSession,
      text: 'skip',
      candidates,
      config: groupConfig,
    });
    assert.equal(finalStep.nextSession.state, 'NEW');
    assert.equal(finalStep.emailAction.to, 'hiring.lead@acme.com');
    assert.deepEqual(finalStep.emailAction.extraEmails, ['cto@acme.com', 'hr@acme.com']);
    assert.equal(finalStep.emailAction.includeInterviewSlots, true);
    assert.equal(finalStep.emailAction.wantsCalendarInvite, true);
    assert.equal(finalStep.emailAction.specificInstructions, '');
    assert.deepEqual(finalStep.emailAction.candidateIds, ['EMP-102']);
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
      text: 'end',
      candidates,
      config: groupConfig,
    });
    assert.equal(declined.nextSession.state, 'NEW');
    assert.match(declined.replies[0].text, /Thank you for connecting with \*?EdgeExa\*?/i);

    const oldOptionFour = handleBotMessage({
      session: {
        state: 'AWAITING_INTERVIEW_PROMPT',
        requirement: {},
        matchedCandidateIds: ['EMP-101'],
        selectedCandidateIds: ['EMP-101'],
      },
      text: '4',
      candidates,
      config: groupConfig,
    });
    assert.equal(oldOptionFour.nextSession.state, 'AWAITING_INTERVIEW_PROMPT');
    assert.doesNotMatch(oldOptionFour.replies[0].text, /Conclude Session/i);
    assert.match(oldOptionFour.replies[0].text, /\*end\* — End Session/);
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

  it('builds escaped requirement email content with 2-hour revert time and sanitized subject', () => {
    const reqEmail = buildRequirementEmailContent({
      requirement: {
        raw: 'SAP HANA <script>alert(1)</script>\r\nInjected: yes',
        platform: 'SAP',
        modules: ['HANA'],
        experienceMin: 10,
        experienceMax: 12,
        role: 'Architect',
      },
      requesterPhone: '+919999999999',
      requesterName: 'Nishant <Team>',
      groupName: 'Client A',
      specificInstructions: 'Need <b>EST overlap</b> & fast onboarding',
    });
    assert.doesNotMatch(reqEmail.subject, /[\r\n]/);
    assert.doesNotMatch(reqEmail.html, /<script>/);
    assert.match(reqEmail.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(reqEmail.html, /Specific Instructions \/ Additional Notes/);
    assert.match(reqEmail.html, /&lt;b&gt;EST overlap&lt;\/b&gt; &amp; fast onboarding/);
    assert.match(reqEmail.text, /Specific Instructions \/ Additional Notes:/);
    assert.match(reqEmail.html, /immediately available/i);
    assert.match(reqEmail.html, /immediate match/i);
    assert.doesNotMatch(reqEmail.html, /unable to find a matching profile/i);
    assert.match(reqEmail.html, /Within 2 hours/i);
    assert.match(reqEmail.text, /Expected Revert Time: Within 2 hours/i);
    assert.match(reqEmail.text, /Modules: HANA/);
    assert.match(reqEmail.text, /Experience: 10–12 years/);
    assert.match(reqEmail.text, /Role: Architect/);
    assert.equal(isLikelyGroupChatter('send over email', 'AWAITING_NO_MATCH_ACTION'), false);
    assert.equal(isLikelyGroupChatter('email requirement', 'AWAITING_NO_MATCH_ACTION'), false);
  });

  it('escapes HTML and includes interview slots only when requested', () => {
    const xssCandidate = {
      ...candidates[0],
      name: '<script>alert(1)</script>',
      summary: '5+ yrs & "AI"',
    };
    const withSlots = buildCandidateEmailContent({
      candidates: [xssCandidate],
      includeInterviewSlots: true,
      preferredInterviewSlot: 'Friday 11 AM IST <script>x</script>',
      wantsCalendarInvite: true,
      specificInstructions: 'Prefer <img src=x> video panel',
    });
    assert.doesNotMatch(withSlots.html, /<script>/);
    assert.match(withSlots.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(withSlots.html, /Preferred Interview Slots/);
    assert.match(withSlots.html, /Calendar Invite Requested:<\/strong> Yes/);
    assert.match(withSlots.html, /Friday 11 AM IST/);
    assert.match(withSlots.html, /Specific Instructions \/ Additional Notes/);
    assert.match(withSlots.html, /&lt;img src=x&gt; video panel/);

    const withoutSlots = buildCandidateEmailContent({
      candidates: [candidates[0]],
      includeInterviewSlots: false,
    });
    assert.doesNotMatch(withoutSlots.html, /Preferred Interview Slots/);
    assert.doesNotMatch(withoutSlots.html, /Salary Range:/);
  });

  it('supports 2+ slot parsing, extra emails, navigation history, cross-reply guard, PDF priority, and spokesperson routing', () => {
    // 2+ slot parsing
    assert.equal(parseInterviewSlots('Tomorrow, 3:00 PM IST').length, 1);
    assert.equal(parseInterviewSlots('Tomorrow 3 PM IST or Tomorrow 3 PM IST').length, 1);
    assert.equal(parseInterviewSlots('Tomorrow 3 PM IST or 26 Dec, 11 AM IST').length, 2);
    assert.equal(parseInterviewSlots('1. Mon 10 AM IST\n2. Tue 2 PM IST').length, 2);
    assert.deepEqual(
      extractEmails('add hr@acme.com, Lead@Acme.com and hr@acme.com'),
      ['hr@acme.com', 'lead@acme.com'],
    );

    // Navigation: welcome menu has NO nav footer; subsequent menus have all 3 controls
    const welcome = handleBotMessage({ session: null, text: '@bot', candidates, config: groupConfig });
    assert.doesNotMatch(welcome.replies[0].text, /\*back\* — Back/);

    const snap = handleBotMessage({ session: welcome.nextSession, text: '1', candidates, config: groupConfig });
    assert.equal(snap.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.match(snap.replies[1].text, /\*back\* — Back/);
    assert.match(snap.replies[1].text, /\*menu\* — Main Menu/);
    assert.match(snap.replies[1].text, /\*end\* — End Session/);
    assert.doesNotMatch(snap.replies[1].text, /abort/i);

    const emp = handleBotMessage({ session: snap.nextSession, text: '101', candidates, config: groupConfig });
    assert.equal(emp.nextSession.state, 'AWAITING_INTERVIEW_PROMPT');

    // "back" restores EXACT prior snapshot content (full_list_image + caption)
    const backToSnap = handleBotMessage({ session: emp.nextSession, text: 'back', candidates, config: groupConfig });
    assert.equal(backToSnap.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(backToSnap.replies[0].type, 'full_list_image');
    assert.match(backToSnap.replies[1].text, /available \*ServiceNow\* profiles/i);

    // Cross-reply guard
    assert.equal(
      isCrossReplyToOtherMember({
        quotedParticipant: '919999999999@s.whatsapp.net',
        senderJid: '918299630937@s.whatsapp.net',
        botBareIds: ['918384868688@s.whatsapp.net', '12345@lid'],
      }),
      true,
    );
    assert.equal(
      isCrossReplyToOtherMember({
        quotedParticipant: '918384868688@s.whatsapp.net',
        senderJid: '918299630937@s.whatsapp.net',
        botBareIds: ['918384868688@s.whatsapp.net'],
      }),
      false,
    );
    assert.equal(
      isCrossReplyToOtherMember({
        quotedParticipant: '918299630937@s.whatsapp.net',
        senderJid: '918299630937@s.whatsapp.net',
        botBareIds: ['918384868688@s.whatsapp.net'],
      }),
      false,
    );

    // Spokesperson TO / Client CC routing + fallback
    const routed = resolveEmailRecipients({
      clientEmail: 'client@acme.com',
      spokespersonEmail: 'spoke@edgeexa.com',
      extraEmails: ['mgr@acme.com', 'spoke@edgeexa.com'],
      groupCcEmails: ['ops@edgeexa.com', 'client@acme.com'],
    });
    assert.equal(routed.to, 'spoke@edgeexa.com');
    assert.deepEqual(routed.cc, ['client@acme.com', 'mgr@acme.com', 'ops@edgeexa.com']);
    assert.equal(routed.usedFallback, false);

    const fallback = resolveEmailRecipients({
      clientEmail: 'client@acme.com',
      spokespersonEmail: '',
      extraEmails: ['mgr@acme.com'],
      groupCcEmails: ['ops@edgeexa.com'],
    });
    assert.equal(fallback.to, 'client@acme.com');
    assert.deepEqual(fallback.cc, ['mgr@acme.com', 'ops@edgeexa.com']);
    assert.equal(fallback.usedFallback, true);

    // PDF magic bytes + email PDF-only priority (hides image link when cvPdfUrl present)
    assert.equal(isPdfBuffer(Buffer.from('%PDF-1.7\nhello')), true);
    assert.equal(isPdfBuffer(Buffer.from('not a pdf')), false);
    const pdfEmail = buildCandidateEmailContent({
      candidates: [{ ...candidates[0], cvPdfUrl: 'https://res.cloudinary.com/demo/raw/upload/emp-101.pdf' }],
      includeInterviewSlots: false,
    });
    assert.match(pdfEmail.html, /Download Full CV \(PDF\)/);
    assert.doesNotMatch(pdfEmail.html, /View Full CV/);
    assert.match(pdfEmail.text, /Full CV \(PDF\):/);
    assert.doesNotMatch(pdfEmail.text, /CV Link:/);
  });

  it('includes salaryRange only in email content and never leaks it onto WhatsApp messages', () => {
    const withSalary = {
      ...candidates[0],
      salaryRange: '18-24 LPA <secret>',
    };

    const email = buildCandidateEmailContent({
      candidates: [withSalary],
      includeInterviewSlots: false,
    });
    assert.match(email.text, /Salary Range: 18-24 LPA <secret>/);
    assert.match(email.html, /<strong>Salary Range:<\/strong> 18-24 LPA &lt;secret&gt;/);

    const waRes = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', requirement: {}, matchedCandidateIds: [withSalary.candidateId] },
      text: withSalary.candidateId,
      candidates: [withSalary],
      config: groupConfig,
    });
    assert.doesNotMatch(JSON.stringify(waRes.replies), /18-24 LPA|salary/i);

    const waNoImg = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', requirement: {}, matchedCandidateIds: [withSalary.candidateId] },
      text: withSalary.candidateId,
      candidates: [{ ...withSalary, cvImageUrl: null }],
      config: groupConfig,
    });
    assert.doesNotMatch(JSON.stringify(waNoImg.replies), /18-24 LPA|salary/i);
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

  it('paginates bench snapshots at 6 employees per page and wraps all modules without ellipsis', () => {
    assert.equal(SNAPSHOT_PAGE_SIZE, 6);
    const longModules = [
      'ITSM',
      'ITOM Visibility',
      'ITOM Health',
      'CMDB',
      'CSDM',
      'HRSD',
      'SPM',
      'IRM',
      'GRC',
      'SAM',
      'HAM',
      'Now Assist',
      'Flow Designer',
      'IntegrationHub',
    ];
    const wrapped = wrapTextLines(longModules.join(', '), 42, Infinity);
    assert.ok(wrapped.length >= 2);
    assert.equal(wrapped.join(' ').includes('…'), false);
    assert.match(wrapped.join(' '), /IntegrationHub/);

    const eightCandidates = Array.from({ length: 8 }, (_, idx) => ({
      candidateId: `EMP-${101 + idx}`,
      name: `Consultant ${idx + 1}`,
      platform: 'ServiceNow',
      title: 'ServiceNow Specialist',
      modules: longModules,
      serviceNowExperience: '6+ Years',
      certifications: ['CSA', 'CAD'],
      location: 'Remote (IND)',
      active: true,
    }));

    const page0 = renderCandidateListPng(eightCandidates, { heading: 'Bench', page: 0 });
    const page1 = renderCandidateListPng(eightCandidates, { heading: 'Bench', page: 1 });
    assert.deepEqual([...page0.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.deepEqual([...page1.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // 8 employees split equally: [4, 4]
    assert.equal(computeSnapshotPageInfo(8, 0).count, 4);
    assert.equal(computeSnapshotPageInfo(8, 1).count, 4);
    // 9 -> [5, 4], 10 -> [5, 5], 20 -> [5, 5, 5, 5]
    assert.deepEqual(
      [computeSnapshotPageInfo(9, 0).count, computeSnapshotPageInfo(9, 1).count],
      [5, 4],
    );
    assert.equal(computeSnapshotPageInfo(9, 0).nextCount, 4);
    assert.equal(computeSnapshotPageInfo(9, 1).prevCount, 5);
    assert.deepEqual(
      [computeSnapshotPageInfo(10, 0).count, computeSnapshotPageInfo(10, 1).count],
      [5, 5],
    );
    assert.deepEqual(
      [0, 1, 2, 3].map((p) => computeSnapshotPageInfo(20, p).count),
      [5, 5, 5, 5],
    );
    assert.deepEqual(
      [0, 1, 2].map((p) => computeSnapshotPageInfo(13, p).count),
      [5, 4, 4],
    );
    assert.deepEqual(
      [0, 1].map((p) => computeSnapshotPageInfo(12, p).count),
      [6, 6],
    );
  });
});

describe('group interactive buttons, pagination, resume, and template reply parsing', () => {
  it('emits reply_buttons for all locked group and DM states', () => {
    const dmWelcome = handleBotMessage({
      session: null,
      text: 'edgeexa',
      candidates,
      config: { ...groupConfig, isGroupSession: false, groupTriggered: false },
    });
    assert.equal(dmWelcome.replies[0].type, 'reply_buttons');
    assert.deepEqual(
      dmWelcome.replies[0].buttons.map((b) => b.id),
      ['1', '2', '3', 'end'],
    );

    const grpWelcome = handleBotMessage({ session: null, text: '@bot', candidates, config: groupConfig });
    assert.equal(grpWelcome.replies[0].type, 'reply_buttons');
    assert.deepEqual(
      grpWelcome.replies[0].buttons.map((b) => b.id),
      ['1', '2', 'end'],
    );
    const exitFromWelcome = handleBotMessage({
      session: grpWelcome.nextSession,
      text: 'end',
      candidates,
      config: groupConfig,
    });
    assert.equal(exitFromWelcome.nextSession.state, 'NEW');

    const reqPrompt = handleBotMessage({
      session: grpWelcome.nextSession,
      text: '2',
      candidates,
      config: groupConfig,
    });
    assert.equal(reqPrompt.replies[0].type, 'reply_buttons');
    assert.deepEqual(
      reqPrompt.replies[0].buttons.map((b) => b.id),
      ['back', 'menu', 'end'],
    );

    const noMatch = handleBotMessage({
      session: reqPrompt.nextSession,
      text: 'SAP HANA 12+ yrs',
      candidates,
      config: groupConfig,
    });
    assert.equal(noMatch.replies[0].type, 'reply_buttons');
    assert.deepEqual(
      noMatch.replies[0].buttons.map((b) => b.id),
      ['1', 'back', 'menu', 'end'],
    );
    assert.equal(noMatch.replies[0].buttons[0].text, '✉️ Email Requirement');
    assert.match(noMatch.replies[0].body, /I can email the requirement/i);
    assert.doesNotMatch(noMatch.replies[0].body, /forward/i);
    assert.match(noMatch.replies[0].body, /couldn't find a suitable match in our immediate bench/i);
    assert.match(noMatch.replies[0].body, /Account Associate/i);
    assert.match(noMatch.replies[0].body, /in CC/i);
    assert.doesNotMatch(noMatch.replies[0].body, /unable to find a match/i);

    const shortlistStep = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', matchedCandidateIds: ['EMP-101', 'EMP-102'], requirement: {} },
      text: '101, 102',
      candidates,
      config: groupConfig,
    });
    assert.equal(shortlistStep.nextSession.state, 'AWAITING_SHORTLIST');
    const shortlistPrompt = shortlistStep.replies[shortlistStep.replies.length - 1];
    assert.equal(shortlistPrompt.type, 'reply_buttons');
    assert.deepEqual(
      shortlistPrompt.buttons.map((b) => b.id),
      ['all', 'back', 'menu', 'end'],
    );
    assert.equal(shortlistPrompt.buttons[0].text, '✅ All (2)');
    assert.equal(isLikelyGroupChatter('✅ All (2)', 'AWAITING_SHORTLIST'), false);
    assert.equal(
      isLikelyGroupChatter('101, 102', 'AWAITING_SHORTLIST', { poolIds: ['EMP-101', 'EMP-102'] }),
      false,
    );

    // Selecting specific ID(s) narrows shortlist before entering interview/email prompt.
    const narrowed = handleBotMessage({
      session: shortlistStep.nextSession,
      text: '102',
      candidates,
      config: groupConfig,
    });
    assert.equal(narrowed.nextSession.state, 'AWAITING_INTERVIEW_PROMPT');
    assert.deepEqual(narrowed.nextSession.selectedCandidateIds, ['EMP-102']);

    // Tapping "All (2)" keeps all shared profiles and moves to interview/email prompt.
    const postCv = handleBotMessage({
      session: shortlistStep.nextSession,
      text: 'all',
      candidates,
      config: groupConfig,
    });
    assert.equal(postCv.nextSession.state, 'AWAITING_INTERVIEW_PROMPT');
    assert.deepEqual(postCv.nextSession.selectedCandidateIds, ['EMP-101', 'EMP-102']);
    const postCvPrompt = postCv.replies[postCv.replies.length - 1];
    assert.equal(postCvPrompt.type, 'reply_buttons');
    assert.deepEqual(
      postCvPrompt.buttons.map((b) => b.id),
      ['1', '2', '3', 'menu', 'end'],
    );

    const targetStep = handleBotMessage({
      session: postCv.nextSession,
      text: '1',
      candidates,
      config: groupConfig,
    });
    assert.deepEqual(
      targetStep.replies[0].buttons.map((b) => b.id),
      ['1', 'back', 'menu', 'end'],
    );

    const slotStep = handleBotMessage({
      session: targetStep.nextSession,
      text: '1',
      candidates,
      config: groupConfig,
    });
    assert.deepEqual(
      slotStep.replies[0].buttons.map((b) => b.id),
      ['back', 'menu', 'end'],
    );

    const calStep = handleBotMessage({
      session: slotStep.nextSession,
      text: '1. Mon 10 AM IST\n2. Tue 2 PM IST',
      candidates,
      config: groupConfig,
    });
    assert.deepEqual(
      calStep.replies[0].buttons.map((b) => b.id),
      ['1', '2', 'back', 'menu', 'end'],
    );

    const confirmStep = handleBotMessage({
      session: calStep.nextSession,
      text: '1',
      candidates,
      config: { ...groupConfig, savedClientEmail: 'client@acme.com' },
    });
    assert.deepEqual(
      confirmStep.replies[0].buttons.map((b) => b.id),
      ['1', '2', 'back', 'menu', 'end'],
    );

    const emailStep = handleBotMessage({
      session: confirmStep.nextSession,
      text: '2',
      candidates,
      config: groupConfig,
    });
    assert.deepEqual(
      emailStep.replies[0].buttons.map((b) => b.id),
      ['back', 'menu', 'end'],
    );

    const extraStep = handleBotMessage({
      session: emailStep.nextSession,
      text: 'lead@acme.com',
      candidates,
      config: groupConfig,
    });
    assert.deepEqual(
      extraStep.replies[0].buttons.map((b) => b.id),
      ['no', 'back', 'menu', 'end'],
    );

    // Resume Step keeps buttons and skips images
    const resumed = handleBotMessage({
      session: extraStep.nextSession,
      text: 'resume',
      candidates,
      config: groupConfig,
    });
    assert.equal(resumed.nextSession.state, 'AWAITING_EXTRA_EMAILS');
    assert.equal(resumed.replies[0].type, 'reply_buttons');
    assert.match(resumed.replies[0].body, /Resuming right where we left off/i);
    assert.deepEqual(
      resumed.replies[0].buttons.map((b) => b.id),
      ['no', 'back', 'menu', 'end'],
    );

    const instructionsStep = handleBotMessage({
      session: resumed.nextSession,
      text: 'no',
      candidates,
      config: groupConfig,
    });
    assert.equal(instructionsStep.nextSession.state, 'AWAITING_SPECIFIC_INSTRUCTIONS');
    assert.equal(instructionsStep.replies[0].type, 'reply_buttons');
    assert.deepEqual(
      instructionsStep.replies[0].buttons.map((b) => b.id),
      ['skip', 'back', 'menu', 'end'],
    );
    const completed = handleBotMessage({
      session: instructionsStep.nextSession,
      text: 'Need overlap with US Eastern mornings',
      candidates,
      config: groupConfig,
    });
    assert.equal(completed.nextSession.state, 'NEW');
    assert.equal(completed.emailAction.specificInstructions, 'Need overlap with US Eastern mornings');
    assert.equal(isLikelyGroupChatter('Need overlap with US Eastern mornings', 'AWAITING_SPECIFIC_INSTRUCTIONS'), false);
  });

  it('paginates AWAITING_NEXT_ACTION evenly (9 -> 5, 4 with Next 4 / Prev 5) and preserves page across Back to Snapshot', () => {
    const nineCandidates = Array.from({ length: 9 }, (_, idx) => ({
      candidateId: `EMP-${101 + idx}`,
      name: `Candidate ${idx + 1}`,
      platform: 'ServiceNow',
      title: 'ServiceNow Specialist',
      modules: ['ITSM'],
      experienceYearsMin: 5,
      active: true,
    }));

    const p0 = handleBotMessage({
      session: { state: 'GROUP_MENU', requirement: {}, matchedCandidateIds: [] },
      text: '1',
      candidates: nineCandidates,
      config: groupConfig,
    });
    assert.equal(p0.nextSession.snapshotPage, 0);
    assert.equal(p0.replies[0].page, 0);
    assert.equal(p0.replies[0].pageSize, 6);
    assert.equal(p0.replies[1].buttons.find((b) => b.id === 'page_next')?.text, '➡️ Next 4');
    assert.equal(p0.replies[1].buttons.some((b) => b.id === 'page_prev'), false);
    assert.match(p0.replies[1].body, /1–5.*9/);

    const p1 = handleBotMessage({
      session: p0.nextSession,
      text: 'page_next',
      candidates: nineCandidates,
      config: groupConfig,
    });
    assert.equal(p1.nextSession.snapshotPage, 1);
    assert.equal(p1.replies[0].page, 1);
    assert.equal(p1.replies[1].buttons.find((b) => b.id === 'page_prev')?.text, '⬅️ Prev 5');
    assert.equal(p1.replies[1].buttons.some((b) => b.id === 'page_next'), false);
    assert.match(p1.replies[1].body, /6–9.*9/);

    const pick107 = handleBotMessage({
      session: p1.nextSession,
      text: '107',
      candidates: nineCandidates,
      config: groupConfig,
    });
    assert.equal(pick107.nextSession.snapshotPage, 1);

    const backToSnap = handleBotMessage({
      session: pick107.nextSession,
      text: '3',
      candidates: nineCandidates,
      config: groupConfig,
    });
    assert.equal(backToSnap.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(backToSnap.nextSession.snapshotPage, 1);
    assert.equal(backToSnap.replies[0].page, 1);

    // All Snapshots sends ALL 9 profiles even when maxProfilesPerSearch is 5 (no silent truncation).
    assert.equal(p0.replies[1].buttons.find((b) => b.id === 'all')?.text, '📂 All Profiles (9)');
    const allNine = handleBotMessage({
      session: p0.nextSession,
      text: 'all',
      candidates: nineCandidates,
      config: { ...groupConfig, maxProfilesPerSearch: 5 },
    });
    assert.equal(allNine.nextSession.selectedCandidateIds.length, 9);
    assert.deepEqual(
      allNine.replies.filter((r) => r.type === 'generated_snapshot').map((r) => r.candidateId),
      nineCandidates.map((c) => c.candidateId),
    );
    assert.equal(
      p0.replies[1].buttons.find((b) => b.id === 'back')?.text,
      '🔙 Back',
    );
  });

  it('extracts templateButtonReplyMessage and interactiveResponseMessage IDs and allows them in chatter guard', () => {
    const templateReply = {
      templateButtonReplyMessage: {
        selectedId: 'page_next',
        selectedDisplayText: '➡️ Next 6',
        selectedIndex: 0,
      },
    };
    assert.equal(extractIncomingText(templateReply), 'page_next');

    const wrappedTemplate = {
      ephemeralMessage: {
        message: templateReply,
      },
    };
    assert.equal(extractIncomingText(wrappedTemplate), 'page_next');

    const nativeFlowReply = {
      interactiveResponseMessage: {
        body: { text: '↩️ Resume Step' },
        nativeFlowResponseMessage: {
          name: 'quick_reply',
          paramsJson: JSON.stringify({ id: 'resume' }),
          version: 1,
        },
      },
    };
    assert.equal(extractIncomingText(nativeFlowReply), 'resume');

    assert.equal(isLikelyGroupChatter('page_next', 'AWAITING_NEXT_ACTION'), false);
    assert.equal(isLikelyGroupChatter('page_prev', 'AWAITING_NEXT_ACTION'), false);
    assert.equal(isLikelyGroupChatter('resume', 'AWAITING_NEXT_ACTION'), false);
    assert.equal(isLikelyGroupChatter('share query', 'AWAITING_NO_MATCH_ACTION'), false);
    assert.equal(isLikelyGroupChatter('List Specific Profiles', 'AWAITING_NO_MATCH_ACTION'), false);
    assert.equal(isLikelyGroupChatter('specific requirement', 'AWAITING_NO_MATCH_ACTION'), false);
    assert.equal(isLikelyGroupChatter('specific need', 'AWAITING_NO_MATCH_ACTION'), false);
    assert.equal(isLikelyGroupChatter('📋 List All Bench Profiles', 'GROUP_MENU'), false);
    // Button display text with emojis must never falsely trigger group chatter warning.
    for (const label of ['🎯 List Specific Profiles', '📂 All Profiles (9)', '➡️ Next 4', '⬅️ Prev 5', '🔙 Back', '📋 Main Menu', '❌ Exit', '↩️ Resume Step', '⏸️ Pause 10 min', '↩️ Resume Now', '🔄 Start Fresh']) {
      assert.equal(isLikelyGroupChatter(label, 'AWAITING_NEXT_ACTION'), false, `chatter flagged: ${label}`);
    }
    assert.equal(isLikelyGroupChatter('⏭️ Skip CC', 'AWAITING_EXTRA_EMAILS'), false);
    assert.equal(isLikelyGroupChatter('✅ Confirm Email', 'AWAITING_EMAIL_CONFIRM'), false);
    assert.equal(isLikelyGroupChatter('✉️ Share Requirement', 'AWAITING_NO_MATCH_ACTION'), false);

    // Group mentions must prefer @s.whatsapp.net and never emit raw @lid digits on WhatsApp Web.
    assert.deepEqual(
      buildGroupMention({ mentionJid: '918299630937:2@s.whatsapp.net', fallbackName: 'Sagar' }),
      { prefix: '@918299630937 ', mentions: ['918299630937@s.whatsapp.net'] },
    );
    assert.deepEqual(
      buildGroupMention({ mentionJid: '249332112568538@lid', fallbackName: 'Sagar Tripathi' }),
      { prefix: 'Sagar Tripathi, ', mentions: undefined },
    );
    assert.deepEqual(
      buildGroupMention({ mentionJid: '249332112568538@lid', fallbackName: '' }),
      { prefix: '', mentions: undefined },
    );

    // Client WhatsApp confirmation must never leak internal group CC or spokesperson emails.
    const confSpoke = formatClientEmailConfirmation({
      clientEmail: 'client@acme.com',
      extraEmails: ['hr@acme.com'],
      hasSpokesperson: true,
    });
    assert.equal(
      confSpoke,
      "to our account associate (you're copied in CC at *client@acme.com*, along with *hr@acme.com*)",
    );
    const confNoExtra = formatClientEmailConfirmation({
      clientEmail: 'client@acme.com',
      extraEmails: [],
      hasSpokesperson: true,
    });
    assert.equal(confNoExtra, "to our account associate (you're copied in CC at *client@acme.com*)");
    const confFallback = formatClientEmailConfirmation({
      clientEmail: 'client@acme.com',
      extraEmails: ['lead@acme.com'],
      hasSpokesperson: false,
    });
    assert.equal(confFallback, 'to *client@acme.com* (CC: *lead@acme.com*)');

    // Verify false-positive cross-reply fix: sentBotMessageIds & bot phone digits never flag bot replies.
    assert.equal(
      isCrossReplyToOtherMember({
        quotedParticipant: '999888777@lid',
        quotedStanzaId: 'BOT_MSG_123',
        sentBotMessageIds: new Set(['BOT_MSG_123']),
        senderJid: '918299630937@s.whatsapp.net',
        botBareIds: ['918384868688@s.whatsapp.net'],
      }),
      false,
    );
    assert.equal(
      isCrossReplyToOtherMember({
        quotedParticipant: '918384868688@s.whatsapp.net',
        quotedStanzaId: 'UNKNOWN_ID',
        sentBotMessageIds: new Set(),
        senderJid: '918299630937@s.whatsapp.net',
        botBareIds: [],
        botPhoneDigits: '+918384868688',
      }),
      false,
    );

    // Single-employee snapshot hides Send All button and "Reply *all*" text; welcome body stays button-only (no 1/2 lines).
    const welcomeCheck = handleBotMessage({ session: null, text: '@bot', candidates, config: groupConfig });
    assert.match(welcomeCheck.replies[0].body, /virtual assistant/i);
    assert.doesNotMatch(welcomeCheck.replies[0].body, /Please reply with|1\.\s+📋/i);
    assert.match(welcomeCheck.replies[0].text, /1\.\s+📋/);
    const noMatchCheck = handleBotMessage({
      session: { state: 'AWAITING_REQUIREMENT', requirement: {}, matchedCandidateIds: [] },
      text: 'SAP HANA 12+ yrs',
      candidates,
      config: groupConfig,
    });
    assert.match(noMatchCheck.replies[0].buttons[0].text, /List Specific Profiles/);
    const singleSnap = handleBotMessage({
      session: { state: 'GROUP_MENU', requirement: {}, matchedCandidateIds: [] },
      text: '1',
      candidates: [candidates[0]],
      config: groupConfig,
    });
    assert.equal(singleSnap.replies[1].buttons.some((b) => b.id === 'all'), false);
    assert.ok(singleSnap.replies[1].buttons.some((b) => b.text.includes('List Specific Profiles')));
    assert.doesNotMatch(singleSnap.replies[1].body, /Reply \*all\*/i);
  });
});

describe('P0/P1/P2 audit regression tests', () => {
  it('parses ITOM & role separately and enforces strict role matching instead of returning all candidates', () => {
    const itomReq = parseRequirementInput('Itom senior developer', { knownModules: ['ITSM', 'IRM'] });
    assert.deepEqual(itomReq.modules, ['ITOM']);
    assert.equal(itomReq.role, 'senior developer');
    assert.deepEqual(matchCandidates(candidates, itomReq, { limit: 10 }), []);

    const devReq = parseRequirementInput('ServiceNow Developer', { knownModules: ['ITSM'] });
    assert.equal(devReq.platform, 'ServiceNow');
    assert.deepEqual(devReq.modules, []);
    assert.equal(devReq.role, 'Developer');
    assert.deepEqual(matchCandidates(candidates, devReq, { limit: 10 }), []);

    const specReq = parseRequirementInput('ServiceNow Specialist', { knownModules: ['ITSM'] });
    assert.equal(matchCandidates(candidates, specReq, { limit: 10 }).length, 3);

    const unknownModReq = parseRequirementInput('Workday senior developer', { knownModules: [] });
    assert.deepEqual(unknownModReq.modules, ['Workday']);
    assert.equal(unknownModReq.role, 'senior developer');

    const multiPlatReq = parseRequirementInput('ServiceNow & Ivanti 5+ yrs', { knownModules: [] });
    assert.equal(multiPlatReq.platform, 'ServiceNow & Ivanti');
    assert.equal(multiPlatReq.experienceMin, 5);
    const mixed = [
      ...candidates,
      { candidateId: 'EMP-201', platform: 'Ivanti', modules: ['ISM'], experienceYearsMin: 6, active: true },
    ];
    assert.equal(matchCandidates(mixed, multiPlatReq, { limit: 10 }).length, 4);

    assert.equal(parseRequirementInput('How much has dheerendra tested it ?', { knownModules: ['ITSM'] }), null);
  });

  it('guards against substring traps, punctuated options, and bare @tag in active group sessions', () => {
    // GROUP_MENU negation + punctuated choice
    const negAvail = handleBotMessage({
      session: { state: 'GROUP_MENU', requirement: {}, matchedCandidateIds: [] },
      text: 'I am not available now',
      candidates,
      config: groupConfig,
    });
    assert.equal(negAvail.nextSession.state, 'GROUP_MENU');

    const dotOne = handleBotMessage({
      session: { state: 'GROUP_MENU', requirement: {}, matchedCandidateIds: [] },
      text: '1.',
      candidates,
      config: groupConfig,
    });
    assert.equal(dotOne.nextSession.state, 'AWAITING_NEXT_ACTION');

    const parenOne = handleBotMessage({
      session: { state: 'MAIN_MENU', requirement: {}, matchedCandidateIds: [] },
      text: '1)',
      candidates,
      config: { ...groupConfig, isGroupSession: false },
    });
    assert.equal(parenOne.nextSession.state, 'AWAITING_REQUIREMENT');

    // AWAITING_NEXT_ACTION negation + bare @tag reminder
    const notCv = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', requirement: {}, matchedCandidateIds: ['EMP-101'] },
      text: 'do not send cv',
      candidates,
      config: groupConfig,
    });
    assert.equal(notCv.nextSession.state, 'AWAITING_NEXT_ACTION');

    const bareTag = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', requirement: {}, matchedCandidateIds: ['EMP-103'] },
      text: '',
      candidates,
      config: groupConfig,
    });
    assert.equal(bareTag.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.match(bareTag.replies[0].text, /I'm right here/i);

    // AWAITING_INTERVIEW_PROMPT: "knowledge" / "now" must NOT abort; "not now" closes instead of scheduling
    for (const msg of ['I need more knowledge on his profile', 'can we do this now']) {
      const r = handleBotMessage({
        session: {
          state: 'AWAITING_INTERVIEW_PROMPT',
          matchedCandidateIds: ['EMP-101'],
          selectedCandidateIds: ['EMP-101'],
          requirement: {},
        },
        text: msg,
        candidates,
        config: groupConfig,
      });
      assert.equal(r.nextSession.state, 'AWAITING_INTERVIEW_PROMPT');
    }

    const schedLater = handleBotMessage({
      session: {
        state: 'AWAITING_INTERVIEW_PROMPT',
        matchedCandidateIds: ['EMP-101'],
        selectedCandidateIds: ['EMP-101'],
        requirement: {},
      },
      text: 'schedule later, not now',
      candidates,
      config: groupConfig,
    });
    assert.equal(schedLater.nextSession.state, 'NEW');

    // AWAITING_INTERVIEW_TARGET: "not all, only 101" selects only EMP-101
    const notAll = handleBotMessage({
      session: {
        state: 'AWAITING_INTERVIEW_TARGET',
        matchedCandidateIds: ['EMP-101', 'EMP-102'],
        selectedCandidateIds: ['EMP-101', 'EMP-102'],
        includeInterviewSlots: true,
        requirement: {},
      },
      text: 'not all, only 101',
      candidates,
      config: groupConfig,
    });
    assert.deepEqual(notAll.nextSession.emailTargetIds, ['EMP-101']);

    // AWAITING_CALENDAR_INVITE: ambiguous/non-answers re-prompt instead of defaulting false/true
    for (const msg of ['I do not know', 'please no, wait yes or no?']) {
      const r = handleBotMessage({
        session: {
          state: 'AWAITING_CALENDAR_INVITE',
          emailTargetIds: ['EMP-101'],
          selectedCandidateIds: ['EMP-101'],
          includeInterviewSlots: true,
          preferredInterviewSlot: 'a\nb',
          requirement: {},
        },
        text: msg,
        candidates,
        config: groupConfig,
      });
      assert.equal(r.nextSession.state, 'AWAITING_CALENDAR_INVITE');
    }
  });

  it('catches other-member @tags, unusual group chatter, and 0 abort safely', () => {
    const botIds = ['918384868688@s.whatsapp.net', '111222@lid'];
    assert.equal(
      hasOtherMemberMention({ mentionedJids: ['919999999999@s.whatsapp.net'], botBareIds: botIds }),
      true,
    );
    assert.equal(
      hasOtherMemberMention({ mentionedJids: ['111222:4@lid'], botBareIds: botIds }),
      false,
    );

    assert.equal(isLikelyGroupChatter('How much has dheerendra tested it ?', 'AWAITING_NEXT_ACTION'), true);
    assert.equal(isLikelyGroupChatter('you asked not to involve him', 'AWAITING_NEXT_ACTION'), true);
    assert.equal(isLikelyGroupChatter('Pls do all the developer level testing', 'AWAITING_NEXT_ACTION'), true);
    assert.equal(isLikelyGroupChatter('ok', 'AWAITING_NEXT_ACTION'), true);
    assert.equal(isLikelyGroupChatter('call me', 'AWAITING_NEXT_ACTION'), true);
    assert.equal(isLikelyGroupChatter('yes', 'AWAITING_NEXT_ACTION'), true);
    assert.equal(isLikelyGroupChatter('ok', 'GROUP_MENU'), true);
    assert.equal(isLikelyGroupChatter('Pls do all the developer level testing', 'AWAITING_REQUIREMENT'), true);
    assert.equal(isLikelyGroupChatter('ok', 'AWAITING_REQUIREMENT'), true);
    assert.equal(isLikelyGroupChatter('ServiceNow ITSM 5+ yrs', 'AWAITING_REQUIREMENT', { knownModules: ['ITSM'] }), false);
    assert.equal(isLikelyGroupChatter('Itom senior developer', 'AWAITING_REQUIREMENT', { knownModules: ['ITSM'] }), false);
    assert.equal(isLikelyGroupChatter('ok', 'AWAITING_INTERVIEW_SLOT'), true);
    assert.equal(isLikelyGroupChatter('Tomorrow 3 PM', 'AWAITING_INTERVIEW_SLOT'), false);
    assert.equal(isLikelyGroupChatter('not all, only 101', 'AWAITING_INTERVIEW_TARGET', { poolIds: ['EMP-101', 'EMP-102'] }), false);
    assert.equal(isLikelyGroupChatter('101, 102', 'AWAITING_NEXT_ACTION'), false);
    assert.equal(isLikelyGroupChatter('0', 'AWAITING_NEXT_ACTION'), false);
    assert.equal(isLikelyGroupChatter('all', 'AWAITING_NEXT_ACTION'), false);
    assert.equal(isLikelyGroupChatter('hr@edgeexa.com', 'AWAITING_EMAIL'), false);
    assert.equal(isLikelyGroupChatter('call me', 'AWAITING_EMAIL'), true);
    assert.equal(isLikelyGroupChatter('How much has dheerendra tested it ?', 'AWAITING_SUPPORT_QUERY'), false);
    assert.equal(isLikelyGroupChatter('5', 'GROUP_MENU', { allowBareMinutes: true }), false);
    assert.equal(isLikelyGroupChatter('5', 'GROUP_MENU', { allowBareMinutes: false }), false);

    // Ensure "Pls do all the developer level testing" never triggers "all" even inside handleBotMessage
    const plsAll = handleBotMessage({
      session: { state: 'AWAITING_NEXT_ACTION', requirement: {}, matchedCandidateIds: ['EMP-101', 'EMP-102'] },
      text: 'Pls do all the developer level testing',
      candidates,
      config: groupConfig,
    });
    assert.equal(plsAll.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(plsAll.lead, null);

    // Ensure "I need more knowledge..." still stays safe in AWAITING_INTERVIEW_PROMPT
    assert.equal(isLikelyGroupChatter('I need more knowledge on his profile', 'AWAITING_INTERVIEW_PROMPT'), true);

    assert.equal(parseExtendCommand('0'), null);
    assert.deepEqual(parseExtendCommand('0', { allowBareZeroClose: true }), { action: 'close' });
  });

  it('handles contextual IDs, year exclusion, AWAITING_REQUIREMENT ID guard, extra-email errors, and slots', () => {
    assert.deepEqual(extractCandidateIds('Tell me more about employee 101', { allowBareNumbers: true }), ['EMP-101']);
    assert.deepEqual(extractCandidateIds('2026', { allowBareNumbers: true }), []);

    const bareInReq = handleBotMessage({
      session: { state: 'AWAITING_REQUIREMENT', requirement: {}, matchedCandidateIds: [] },
      text: '101',
      candidates,
      config: groupConfig,
    });
    assert.equal(bareInReq.nextSession.state, 'AWAITING_REQUIREMENT');
    assert.equal(bareInReq.lead, null);
    assert.deepEqual(bareInReq.nextSession.selectedCandidateIds || [], []);
    assert.match(bareInReq.replies[0].text, /Profile IDs can only be selected after viewing/i);

    const explicitInReq = handleBotMessage({
      session: { state: 'AWAITING_REQUIREMENT', requirement: {}, matchedCandidateIds: [] },
      text: 'EMP-103',
      candidates,
      config: groupConfig,
    });
    assert.equal(explicitInReq.nextSession.state, 'AWAITING_REQUIREMENT');
    assert.equal(explicitInReq.lead, null);
    assert.match(explicitInReq.replies[0].text, /Profile IDs can only be selected after viewing/i);

    const badExtra = handleBotMessage({
      session: {
        state: 'AWAITING_EXTRA_EMAILS',
        savedEmail: 'a@b.com',
        emailTargetIds: ['EMP-101'],
        selectedCandidateIds: ['EMP-101'],
        requirement: {},
      },
      text: 'hr@co.com, invalid-email',
      candidates,
      config: groupConfig,
    });
    assert.equal(badExtra.nextSession.state, 'AWAITING_EXTRA_EMAILS');
    assert.match(badExtra.replies[0].text, /invalid-email/i);

    const selfExtra = handleBotMessage({
      session: {
        state: 'AWAITING_EXTRA_EMAILS',
        savedEmail: 'a@b.com',
        emailTargetIds: ['EMP-101'],
        selectedCandidateIds: ['EMP-101'],
        requirement: {},
      },
      text: 'a@b.com',
      candidates,
      config: groupConfig,
    });
    assert.equal(selfExtra.nextSession.state, 'AWAITING_EXTRA_EMAILS');
    assert.match(selfExtra.replies[0].text, /already included/i);

    assert.equal(parseInterviewSlots('24 Dec, 11 AM - 1 PM').length, 1);
    assert.equal(parseInterviewSlots('Tomorrow morning, Day after tomorrow evening').length, 2);
    assert.equal(parseInterviewSlots('25 Dec, 10 AM, 26 Dec, 2 PM').length, 2);
    assert.deepEqual(
      parseInterviewSlots('Today EST 8 AM or 10 AM'),
      ['Today EST 8 AM', '10 AM'],
    );
    assert.deepEqual(
      parseInterviewSlots('Today EST 8AM or 9AM'),
      ['Today EST 8AM', '9AM'],
    );
    assert.deepEqual(
      parseInterviewSlots('Today EST 8 AM .. 9AM'),
      ['Today EST 8 AM', '9AM'],
    );
    assert.deepEqual(
      parseInterviewSlots('Today EST 8 AM/10 AM'),
      ['Today EST 8 AM', '10 AM'],
    );
    assert.deepEqual(
      parseInterviewSlots('Today EST 8 AM / 9AM'),
      ['Today EST 8 AM', '9AM'],
    );
    assert.deepEqual(
      parseInterviewSlots('Today EST 8 AM .. tomorrow IST 10 AM'),
      ['Today EST 8 AM', 'tomorrow IST 10 AM'],
    );
    // Space-separated slots without comma/and/newline must split cleanly.
    assert.deepEqual(
      parseInterviewSlots('Tomorrow 3 PM tomorrow 5 PM'),
      ['Tomorrow 3 PM', 'tomorrow 5 PM'],
    );
    assert.deepEqual(
      parseInterviewSlots('Tomorrow 3 PM today 3 PM'),
      ['Tomorrow 3 PM', 'today 3 PM'],
    );
    assert.deepEqual(
      parseInterviewSlots('Tomorrow 3 PM - 5 PM'),
      ['Tomorrow 3 PM - 5 PM'],
    );

    // Past-slot validation uses explicit slot TZ, else sender's single-TZ phone prefix (+91 -> IST),
    // and NEVER blindly forces IST on US/Canada (+1) or unknown numbers.
    const now7PmIst = Date.parse('2026-12-30T13:39:00Z'); // 7:09 PM IST = 8:39 AM EST
    const resIstPast = validateInterviewSlots(
      parseInterviewSlots('Tomorrow 3 PM today 3 PM'),
      { nowMs: now7PmIst, senderPhone: '919876543210' },
    );
    assert.deepEqual(resIstPast.validSlots, ['Tomorrow 3 PM']);
    assert.equal(resIstPast.pastSlots.length, 1);
    assert.equal(resIstPast.pastSlots[0].slot, 'today 3 PM');
    assert.match(resIstPast.pastSlots[0].currentTimeText, /7:09 PM IST/);

    // US (+1) sender writing "today 3 PM" at 7:09 PM IST is NOT falsely rejected!
    const resUsAllowed = validateInterviewSlots(
      parseInterviewSlots('Tomorrow 3 PM today 3 PM'),
      { nowMs: now7PmIst, senderPhone: '14155551234' },
    );
    assert.deepEqual(resUsAllowed.pastSlots, []);
    assert.deepEqual(resUsAllowed.validSlots, ['Tomorrow 3 PM', 'today 3 PM']);

    // US (+1) sender writing an unambiguously past date (25 Dec on 30 Dec) IS rejected.
    const resUsPastDate = validateInterviewSlots(
      parseInterviewSlots('Tomorrow 3 PM 25 Dec 3 PM'),
      { nowMs: now7PmIst, senderPhone: '14155551234' },
    );
    assert.equal(resUsPastDate.pastSlots.length, 1);
    assert.match(resUsPastDate.pastSlots[0].reason, /date has already passed/i);

    // At 7:09 PM IST, it is 8:39 AM EST -> "today 3 PM EST" is future even for +91 sender!
    const resEstFuture = validateInterviewSlots(
      parseInterviewSlots('Tomorrow 3 PM today 3 PM EST'),
      { nowMs: now7PmIst, senderPhone: '919876543210' },
    );
    assert.deepEqual(resEstFuture.pastSlots, []);
    assert.deepEqual(resEstFuture.validSlots, ['Tomorrow 3 PM', 'today 3 PM EST']);

    // At 8:39 AM EST, "today 6 AM EST" is in the past and rejected with EST clock!
    const resEstPast = validateInterviewSlots(
      parseInterviewSlots('Tomorrow 3 PM today 6 AM EST'),
      { nowMs: now7PmIst, senderPhone: '14155551234' },
    );
    assert.equal(resEstPast.pastSlots.length, 1);
    assert.match(resEstPast.pastSlots[0].currentTimeText, /8:39 AM EST/);

    // End-to-end flow check (+91 sender): rejects "Tomorrow 3 PM today 3 PM" at 7:09 PM IST with clear reason,
    // and accepts "Tomorrow 3 PM tomorrow 5 PM".
    const slotSession = {
      state: 'AWAITING_INTERVIEW_SLOT',
      matchedCandidateIds: ['EMP-101'],
      selectedCandidateIds: ['EMP-101'],
      emailTargetIds: ['EMP-101'],
      includeInterviewSlots: true,
      navHistory: [],
    };
    const rejectedFlow = handleBotMessage({
      session: slotSession,
      text: 'Tomorrow 3 PM today 3 PM',
      candidates: [
        { candidateId: 'EMP-101', name: 'Aarav', platform: 'ServiceNow', modules: ['ITSM'], experienceYearsMin: 5, active: true },
      ],
      config: { isGroupSession: true, senderPhone: '919876543210', nowMs: now7PmIst },
    });
    assert.equal(rejectedFlow.nextSession.state, 'AWAITING_INTERVIEW_SLOT');
    assert.match(rejectedFlow.replies[0].body, /already passed/i);
    assert.match(rejectedFlow.replies[0].body, /7:09 PM IST/);
    assert.match(rejectedFlow.replies[0].body, /Valid future slot/i);

    const acceptedFlow = handleBotMessage({
      session: slotSession,
      text: 'Tomorrow 3 PM tomorrow 5 PM',
      candidates: [
        { candidateId: 'EMP-101', name: 'Aarav', platform: 'ServiceNow', modules: ['ITSM'], experienceYearsMin: 5, active: true },
      ],
      config: { isGroupSession: true, senderPhone: '919876543210', nowMs: now7PmIst },
    });
    assert.equal(acceptedFlow.nextSession.state, 'AWAITING_CALENDAR_INVITE');
    assert.equal(acceptedFlow.nextSession.preferredInterviewSlot, 'Tomorrow 3 PM\ntomorrow 5 PM');
    assert.deepEqual(
      parseInterviewSlots('Today 8 AM... Tomorrow 10 AM… Fri 2 PM'),
      ['Today 8 AM', 'Tomorrow 10 AM', 'Fri 2 PM'],
    );
    assert.deepEqual(
      parseInterviewSlots('Today 8 AM / 29/12/2026 10 AM'),
      ['Today 8 AM', '29/12/2026 10 AM'],
    );
    assert.deepEqual(
      parseInterviewSlots('Today EST 8 AM. Tomorrow IST 10 AM'),
      ['Today EST 8 AM', 'Tomorrow IST 10 AM'],
    );
    assert.deepEqual(
      parseInterviewSlots('Mon 10 AM, Tue 2 PM and Wed 4 PM'),
      ['Mon 10 AM', 'Tue 2 PM', 'Wed 4 PM'],
    );
    assert.deepEqual(
      parseInterviewSlots('1. Today 8 AM .. 2. Tomorrow 10 AM'),
      ['Today 8 AM', 'Tomorrow 10 AM'],
    );
    assert.equal(parseInterviewSlots('Today 8 AM ..').length, 1);
    assert.equal(parseInterviewSlots('29/12/2026 3 PM').length, 1);
    assert.equal(parseInterviewSlots('Tomorrow AM/PM').length, 1);
    assert.equal(parseInterviewSlots('Tomorrow 3 PM. Please confirm.').length, 1);

    const slotStep = handleBotMessage({
      session: {
        state: 'AWAITING_INTERVIEW_SLOT',
        matchedCandidateIds: ['EMP-101'],
        selectedCandidateIds: ['EMP-101'],
        emailTargetIds: ['EMP-101'],
        includeInterviewSlots: true,
        requirement: {},
      },
      text: 'Today EST 8 AM .. tomorrow IST 10 AM',
      candidates,
      // 12:00 UTC = 7:00 AM EST -> "Today EST 8 AM" is 1 hour in the future
      config: { ...groupConfig, nowMs: Date.parse('2026-12-30T12:00:00Z') },
    });
    assert.equal(slotStep.nextSession.state, 'AWAITING_CALENDAR_INVITE');
    assert.equal(slotStep.nextSession.preferredInterviewSlot, 'Today EST 8 AM\ntomorrow IST 10 AM');
  });

  it('hardens SSRF URL checks, Lead.requirement.platform schema, and bridge env validation', () => {
    for (const bad of [
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.1/internal',
      'https://192.168.1.1/admin',
      'https://172.16.0.5/private',
      'https://[::ffff:127.0.0.1]/secret',
      'https://0.0.0.0/test',
      'https://user:pass@example.com/cv.pdf',
    ]) {
      assert.equal(isSafeHttpsUrl(bad), false, `expected blocked: ${bad}`);
    }
    assert.equal(isSafeHttpsUrl('https://res.cloudinary.com/demo/cv.pdf'), true);

    assert.ok(Lead.schema.path('requirement.platform'));

    const defaultEnv = loadEnv({ NODE_ENV: 'development' });
    assert.equal(defaultEnv.smtp.host, 'smtp.hostinger.com');
    assert.equal(defaultEnv.smtp.port, 465);

    const relayEnv = loadEnv({
      NODE_ENV: 'development',
      EMAIL_RELAY_URL: 'https://mail-relay.edgeexa.com/send',
      EMAIL_RELAY_SECRET: 'relay-secret',
    });
    assert.deepEqual(relayEnv.emailRelay, {
      url: 'https://mail-relay.edgeexa.com/send',
      secret: 'relay-secret',
    });

    assert.throws(
      () => loadEnv({ NODE_ENV: 'development', EMAIL_RELAY_URL: 'https://mail-relay.edgeexa.com/send' }),
      /together/i,
    );
    assert.throws(
      () =>
        loadEnv({
          NODE_ENV: 'development',
          EMAIL_RELAY_URL: 'http://insecure.example/send',
          EMAIL_RELAY_SECRET: 'secret',
        }),
      /https:\/\//i,
    );

    assert.throws(
      () => loadEnv({ NODE_ENV: 'development', GMAIL_BRIDGE_URL: 'https://script.google.com/macros/s/x/exec' }),
      /together/i,
    );
    assert.throws(
      () =>
        loadEnv({
          NODE_ENV: 'development',
          GMAIL_BRIDGE_URL: 'http://insecure.example/exec',
          GMAIL_BRIDGE_SECRET: 'secret',
        }),
      /https:\/\//i,
    );
  });

  it('restores bench snapshot on back/previous after invalid ID lookup and avoids misleading hint', () => {
    const welcome = handleBotMessage({ session: null, text: '@bot', candidates, config: groupConfig });
    const snap = handleBotMessage({ session: welcome.nextSession, text: '1', candidates, config: groupConfig });
    assert.equal(snap.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.deepEqual(snap.nextSession.navHistory.map((h) => h.state), ['GROUP_MENU']);

    const bad1 = handleBotMessage({ session: snap.nextSession, text: '192', candidates, config: groupConfig });
    assert.equal(bad1.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(bad1.lead, null);
    assert.match(bad1.replies[0].text, /EMP-192/);
    assert.match(bad1.replies[0].text, /Available Profile IDs: \*101\*, \*102\*, \*103\*/);
    assert.doesNotMatch(bad1.replies[0].text, /Tag me in this group/i);
    assert.deepEqual(bad1.nextSession.navHistory.map((h) => h.state), ['GROUP_MENU', 'AWAITING_NEXT_ACTION']);

    // Second invalid ID must not push duplicate snapshot history entries.
    const bad2 = handleBotMessage({ session: bad1.nextSession, text: '193', candidates, config: groupConfig });
    assert.deepEqual(bad2.nextSession.navHistory.map((h) => h.state), ['GROUP_MENU', 'AWAITING_NEXT_ACTION']);

    // First "back" / "previous" returns the bench snapshot PNG; second returns GROUP_MENU.
    const backToSnap = handleBotMessage({ session: bad2.nextSession, text: 'previous', candidates, config: groupConfig });
    assert.equal(backToSnap.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(backToSnap.replies[0].type, 'full_list_image');
    assert.deepEqual(backToSnap.nextSession.navHistory.map((h) => h.state), ['GROUP_MENU']);

    const backToMenu = handleBotMessage({ session: backToSnap.nextSession, text: 'back', candidates, config: groupConfig });
    assert.equal(backToMenu.nextSession.state, 'GROUP_MENU');
    assert.deepEqual(backToMenu.nextSession.navHistory, []);
  });

  it('gates bare continue/stay/keep going behind warnedAt so normal replies never extend sessions', () => {
    const noWarn = handleBotMessage({
      session: {
        state: 'AWAITING_INTERVIEW_PROMPT',
        requirement: {},
        matchedCandidateIds: ['EMP-102'],
        selectedCandidateIds: ['EMP-102'],
        warnedAt: null,
      },
      text: 'Continue',
      candidates,
      config: groupConfig,
    });
    assert.equal(noWarn.extendSessionMinutes, undefined);
    assert.equal(noWarn.nextSession.state, 'AWAITING_INTERVIEW_PROMPT');
    assert.doesNotMatch(noWarn.replies[0].text, /Session extended/i);

    const withWarn = handleBotMessage({
      session: {
        state: 'AWAITING_INTERVIEW_PROMPT',
        requirement: {},
        matchedCandidateIds: ['EMP-102'],
        selectedCandidateIds: ['EMP-102'],
        warnedAt: new Date(),
      },
      text: 'Continue',
      candidates,
      config: groupConfig,
    });
    assert.equal(withWarn.extendSessionMinutes, 5);
    assert.match(withWarn.replies[0].text, /Session extended by 5 minutes/i);

    const supportWithWarn = handleBotMessage({
      session: {
        state: 'AWAITING_SUPPORT_QUERY',
        requirement: {},
        matchedCandidateIds: [],
        warnedAt: new Date(),
      },
      text: 'continue',
      candidates,
      config: groupConfig,
    });
    assert.equal(supportWithWarn.extendSessionMinutes, undefined);
    assert.equal(supportWithWarn.lead?.type, 'HELP_SUPPORT');

    assert.equal(isLikelyGroupChatter('Continue', 'AWAITING_INTERVIEW_PROMPT', { allowBareMinutes: false }), true);
    assert.equal(isLikelyGroupChatter('Continue', 'AWAITING_INTERVIEW_PROMPT', { allowBareMinutes: true }), false);
  });

  it('resolves bot @lid mentions via lidMapping to prevent false other-member warnings', async () => {
    const botBareIds = ['918384868688@s.whatsapp.net'];
    const mockSock = {
      signalRepository: {
        lidMapping: {
          getPNForLID: async (lid) => {
            if (lid === '555666@lid') return '918384868688@s.whatsapp.net';
            if (lid === '777888@lid') return '919999999999@s.whatsapp.net';
            return null;
          },
        },
      },
    };
    const msgBotLid = {
      extendedTextMessage: {
        text: '@555666 help',
        contextInfo: { mentionedJid: ['555666@lid'] },
      },
    };
    const resolvedBot = await resolveMentionedJids(msgBotLid, mockSock);
    assert.equal(isBotInResolvedMentions(resolvedBot, botBareIds), true);
    assert.equal(
      hasOtherMemberMention({
        mentionedJids: resolvedBot.map((m) => m.resolved || m.raw),
        botBareIds,
      }),
      false,
    );

    const msgOtherLid = {
      extendedTextMessage: {
        text: '@777888 hi',
        contextInfo: { mentionedJid: ['777888@lid'] },
      },
    };
    const resolvedOther = await resolveMentionedJids(msgOtherLid, mockSock);
    assert.equal(isBotInResolvedMentions(resolvedOther, botBareIds), false);
    assert.equal(
      hasOtherMemberMention({
        mentionedJids: resolvedOther.map((m) => m.resolved || m.raw),
        botBareIds,
      }),
      true,
    );
  });
});
