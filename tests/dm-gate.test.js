import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_STATUS_CHECKS_PER_WINDOW,
  STATUS_CHECK_WINDOW_MS,
  buildDmAccessMissingDetailsReply,
  buildDmAccessQueryPromptReply,
  buildDmBlockedReply,
  buildDmGroupChoiceReply,
  buildDmQueueReply,
  buildDmStatusLimitBlockedReply,
  evaluateDmStatusCheck,
  getIstDateKey,
  isWorkEmail,
  parseDmAccessRequestInput,
  pickDmGroupOption,
  resolveDmAccess,
  resolveDmNotifyRecipients,
  responseForDmApprovalStatus,
} from '../src/bot/dmGate.js';
import { MAX_DM_SESSION_EXTENSIONS, handleBotMessage } from '../src/bot/flow.js';
import { matchesDmWakeWord, matchesWakeWord } from '../src/bot/parser.js';
import { dmSettingsSchema } from '../src/config/settings.js';
import { DmAccess } from '../src/models/DmAccess.js';
import { Lead } from '../src/models/Lead.js';
import { SESSION_STATES } from '../src/models/Session.js';
import { buildDmAccessRequestEmailContent } from '../src/services/mailer.js';

describe('DM access gating & edge cases', () => {
  const groupA = { jid: '111@g.us', name: 'Alpha Client Corp', enabled: true };
  const groupB = { jid: '222@g.us', name: 'Beta Systems Ltd', enabled: true };

  it('routes unknown numbers to query_gate and prevents duplicate pending emails', () => {
    assert.deepEqual(
      resolveDmAccess({ dmAccessDoc: null, matchingGroups: [] }),
      { mode: 'query_gate', alreadyPending: false },
    );
    assert.deepEqual(
      resolveDmAccess({ dmAccessDoc: { status: 'PENDING' }, matchingGroups: [] }),
      { mode: 'query_gate', alreadyPending: true },
    );
    const freshPrompt = buildDmAccessQueryPromptReply({ alreadyPending: false });
    assert.match(freshPrompt.text, /Full Name/i);
    assert.match(freshPrompt.text, /Email ID/i);
    assert.match(freshPrompt.text, /Requirement \/ Query/i);
    assert.match(freshPrompt.text, /Rahul Sharma,\s*rahul@domain\.com/i);
    assert.doesNotMatch(freshPrompt.text, /Explore Bench Profiles/i);

    const pendingPrompt = buildDmAccessQueryPromptReply({ alreadyPending: true });
    assert.equal(pendingPrompt.text, buildDmQueueReply().text);
    assert.equal(pendingPrompt.text, buildDmBlockedReply().text);
    assert.match(pendingPrompt.text, /in our queue/i);
    assert.match(pendingPrompt.text, /notified/i);
  });

  it('auto-allows single-group members strictly scoped to that group, and prompts multi-group members to choose', () => {
    assert.deepEqual(
      resolveDmAccess({ dmAccessDoc: null, matchingGroups: [groupA] }),
      { mode: 'group_scoped', groupConfig: groupA },
    );
    assert.deepEqual(
      resolveDmAccess({ dmAccessDoc: null, matchingGroups: [groupA, groupB] }),
      { mode: 'group_select', groups: [groupA, groupB] },
    );

    const choice = buildDmGroupChoiceReply({ groups: [groupA, groupB] });
    assert.equal(choice.type, 'reply_buttons');
    assert.deepEqual(
      choice.buttons.map((b) => b.id),
      ['dm_grp_1', 'dm_grp_2', 'end'],
    );
    assert.deepEqual(pickDmGroupOption('dm_grp_2', [groupA, groupB]), groupB);
    assert.deepEqual(pickDmGroupOption('1', [groupA, groupB]), groupA);
    assert.deepEqual(pickDmGroupOption('beta systems ltd', [groupA, groupB]), groupB);
    assert.equal(pickDmGroupOption('99', [groupA, groupB]), null);
  });

  it('respects BLOCKED override, custom-scoped APPROVED override, and prevents stale auto-approvals', () => {
    assert.deepEqual(
      resolveDmAccess({
        dmAccessDoc: { status: 'BLOCKED' },
        matchingGroups: [groupA],
      }),
      { mode: 'blocked' },
    );
    const blockedText = buildDmBlockedReply().text;
    assert.match(blockedText, /queue/i);
    assert.match(blockedText, /notified/i);
    assert.doesNotMatch(blockedText, /reject|block|isn't available/i);
    const customApproved = { status: 'APPROVED', showAllCandidates: false, assignedCandidateIds: ['EMP-101'] };
    assert.deepEqual(
      resolveDmAccess({
        dmAccessDoc: customApproved,
        matchingGroups: [groupA, groupB],
      }),
      { mode: 'approved', dmAccessDoc: customApproved },
    );

    // Auto-approved via group must NOT keep access after removal from all enabled groups.
    assert.deepEqual(
      resolveDmAccess({
        dmAccessDoc: { status: 'APPROVED', approvalSource: 'GROUP_AUTO', sourceGroupNames: ['Alpha'] },
        matchingGroups: [],
      }),
      { mode: 'query_gate', alreadyPending: false },
    );
    assert.deepEqual(
      resolveDmAccess({
        dmAccessDoc: { status: 'APPROVED', approvalSource: 'GROUP_AUTO', sourceGroupNames: ['Alpha'] },
        matchingGroups: [groupA],
      }),
      { mode: 'group_scoped', groupConfig: groupA },
    );

    // Legacy OPEN_DM records must NOT bypass the approval flow now that the toggle is removed.
    assert.deepEqual(
      resolveDmAccess({
        dmAccessDoc: { status: 'APPROVED', approvalSource: 'OPEN_DM' },
        matchingGroups: [],
      }),
      { mode: 'query_gate', alreadyPending: false },
    );

    // Explicit manual approval still grants access.
    const manualApproved = { status: 'APPROVED', approvalSource: 'MANUAL', showAllCandidates: true };
    assert.deepEqual(
      resolveDmAccess({ dmAccessDoc: manualApproved, matchingGroups: [] }),
      { mode: 'approved', dmAccessDoc: manualApproved },
    );
  });

  it('resolves notification recipients, validates DM settings schema, and escapes email HTML', () => {
    assert.deepEqual(
      resolveDmNotifyRecipients({
        spokespersonEmail: 'Spoke@EdgeExa.com',
        dmNotifyEmail: 'Ops@EdgeExa.com',
        repEmail: 'Rep@EdgeExa.com',
      }),
      { to: 'spoke@edgeexa.com', ccEmails: ['ops@edgeexa.com'] },
    );
    assert.deepEqual(
      resolveDmNotifyRecipients({
        spokespersonEmail: '',
        dmNotifyEmail: 'notify@edgeexa.com',
        repEmail: 'rep@edgeexa.com',
      }),
      { to: 'notify@edgeexa.com', ccEmails: [] },
    );
    assert.equal(dmSettingsSchema.parse({ dmNotifyEmail: '' }).dmNotifyEmail, '');
    assert.throws(() => dmSettingsSchema.parse({ dmNotifyEmail: 'not-an-email' }));

    const email = buildDmAccessRequestEmailContent({
      requesterPhone: '+919876543210',
      requesterName: 'Test <User>',
      requesterEmail: 'rahul@acme.com',
      queryText: 'Need <script>alert(1)</script> ITSM',
    });
    assert.doesNotMatch(email.html, /<script>/);
    assert.match(email.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(email.html, /rahul@acme\.com/);
    assert.match(email.text, /Email: rahul@acme\.com/);
    assert.match(email.html, /DM settings/);

    assert.ok(SESSION_STATES.includes('AWAITING_DM_ACCESS_QUERY'));
    assert.ok(SESSION_STATES.includes('AWAITING_DM_GROUP_CHOICE'));
    assert.ok(Lead.schema.path('type').enumValues.includes('DM_ACCESS_REQUEST'));
    assert.ok(DmAccess.schema.path('phoneDigits'));
    assert.ok(DmAccess.schema.path('statusCheckCount'));
    assert.ok(DmAccess.schema.path('statusCheckDate'));
    assert.ok(DmAccess.schema.path('statusCheckTimestamps'));
  });

  it('enforces 3 status checks within a rolling 5-min window for both PENDING and BLOCKED, pauses for the IST day on 4th, silences 5th+, and resets next day', () => {
    const t0 = new Date('2026-12-29T19:00:00Z'); // 2026-12-30 00:30 IST
    const t1 = new Date(t0.getTime() + 60 * 1000); // +1 min
    const t2 = new Date(t0.getTime() + 2 * 60 * 1000); // +2 min
    const t3 = new Date(t0.getTime() + 3 * 60 * 1000); // +3 min (4th in 5 min -> pause today)
    const t4 = new Date(t0.getTime() + 4 * 60 * 1000); // +4 min (5th -> silent)
    const tAfterWindow = new Date(t0.getTime() + STATUS_CHECK_WINDOW_MS + 1000); // +5m1s
    const nextDay = new Date('2026-12-30T19:00:00Z'); // 2026-12-31 00:30 IST

    assert.equal(getIstDateKey(t0), '2026-12-30');
    assert.equal(getIstDateKey(nextDay), '2026-12-31');
    assert.equal(MAX_STATUS_CHECKS_PER_WINDOW, 3);

    // Identical check flow works on both PENDING and BLOCKED docs.
    for (const status of ['PENDING', 'BLOCKED']) {
      let doc = { status, statusCheckCount: 0, statusCheckDate: '', statusCheckTimestamps: [] };

      const c1 = evaluateDmStatusCheck({ dmAccessDoc: doc, now: t0 });
      assert.equal(c1.action, 'allow');
      assert.equal(c1.nextCount, 1);
      assert.equal(c1.shouldPersist, true);
      doc = { ...doc, statusCheckCount: c1.nextCount, statusCheckDate: c1.dateKey, statusCheckTimestamps: c1.timestamps };

      const c2 = evaluateDmStatusCheck({ dmAccessDoc: doc, now: t1 });
      assert.equal(c2.action, 'allow');
      assert.equal(c2.nextCount, 2);
      doc = { ...doc, statusCheckCount: c2.nextCount, statusCheckDate: c2.dateKey, statusCheckTimestamps: c2.timestamps };

      const c3 = evaluateDmStatusCheck({ dmAccessDoc: doc, now: t2 });
      assert.equal(c3.action, 'allow');
      assert.equal(c3.nextCount, 3);
      doc = { ...doc, statusCheckCount: c3.nextCount, statusCheckDate: c3.dateKey, statusCheckTimestamps: c3.timestamps };

      // Waiting beyond 5 min slides the window cleanly (does NOT trigger pause).
      const spaced = evaluateDmStatusCheck({ dmAccessDoc: doc, now: tAfterWindow });
      assert.equal(spaced.action, 'allow');
      assert.equal(spaced.nextCount, 3);

      // Sending 4th within 5 min pauses for the rest of the IST day.
      const c4 = evaluateDmStatusCheck({ dmAccessDoc: doc, now: t3 });
      assert.equal(c4.action, 'limit_reached');
      assert.equal(c4.nextCount, 4);
      assert.equal(c4.shouldPersist, true);
      const limitReply = buildDmStatusLimitBlockedReply();
      assert.match(limitReply.text, /3 status checks within 5 minutes/i);
      assert.match(limitReply.text, /rest of the day/i);
      assert.match(limitReply.text, /tomorrow/i);
      assert.match(limitReply.text, /notify you/i);
      doc = { ...doc, statusCheckCount: c4.nextCount, statusCheckDate: c4.dateKey, statusCheckTimestamps: c4.timestamps };

      // 5th+ on the same IST day stays silent with zero DB write.
      const c5 = evaluateDmStatusCheck({ dmAccessDoc: doc, now: t4 });
      assert.deepEqual(c5, {
        action: 'silent',
        nextCount: 4,
        dateKey: '2026-12-30',
        timestamps: [],
        shouldPersist: false,
      });

      // Next IST day resets cleanly.
      const reset = evaluateDmStatusCheck({ dmAccessDoc: doc, now: nextDay });
      assert.equal(reset.action, 'allow');
      assert.equal(reset.nextCount, 1);
      assert.equal(reset.dateKey, '2026-12-31');
      assert.equal(reset.shouldPersist, true);
    }
  });

  it('requires mandatory Name, Professional Email ID, and Query in single or sequential DM replies', () => {
    assert.equal(isWorkEmail('rahul@acme.com'), true);
    assert.equal(isWorkEmail('rahul@gmail.com'), false);
    assert.equal(isWorkEmail('rahul@outlook.com'), false);
    assert.equal(isWorkEmail('not-an-email'), false);

    // 1. Labeled single message
    const fullLabeled = parseDmAccessRequestInput(
      'Name: Rahul Sharma\nEmail: rahul@acme.com\nQuery: Need 2 ServiceNow ITSM developers\nImmediate joiners',
    );
    assert.equal(fullLabeled.complete, true);
    assert.deepEqual(fullLabeled.draft, {
      name: 'Rahul Sharma',
      email: 'rahul@acme.com',
      query: 'Need 2 ServiceNow ITSM developers\nImmediate joiners',
    });

    // 2. Comma-separated labeled single line
    const commaLabeled = parseDmAccessRequestInput(
      'Name: Priya Nair, Email: priya@techcorp.in, Query: Need ITOM consultant',
    );
    assert.equal(commaLabeled.complete, true);
    assert.equal(commaLabeled.draft.name, 'Priya Nair');
    assert.equal(commaLabeled.draft.email, 'priya@techcorp.in');
    assert.equal(commaLabeled.draft.query, 'Need ITOM consultant');

    // 3. Unlabeled multi-line
    const unlabeled = parseDmAccessRequestInput('Amit Verma\namit@infotech.co\nLooking for 3 HRSD devs');
    assert.equal(unlabeled.complete, true);
    assert.equal(unlabeled.draft.name, 'Amit Verma');
    assert.equal(unlabeled.draft.email, 'amit@infotech.co');
    assert.equal(unlabeled.draft.query, 'Looking for 3 HRSD devs');

    // 4. Accepts valid personal Gmail (verified via OTP) and rejects disposable/fake emails preserving name & query
    const personal = parseDmAccessRequestInput(
      'Name: Rahul Sharma\nEmail: rahul@gmail.com\nQuery: Need ITSM dev',
    );
    assert.equal(personal.complete, true);
    assert.equal(personal.draft.email, 'rahul@gmail.com');

    const disposable = parseDmAccessRequestInput(
      'Name: Rahul Sharma\nEmail: rahul@mailinator.com\nQuery: Need ITSM dev',
    );
    assert.equal(disposable.complete, false);
    assert.deepEqual(disposable.missing, ['email']);
    assert.equal(disposable.rejectedEmailReason, 'disposable');
    const disposableReply = buildDmAccessMissingDetailsReply(disposable);
    assert.match(disposableReply.text, /Temporary\/disposable/i);
    assert.match(disposableReply.text, /rahul@mailinator\.com/);

    // 5. Ignores repeated wake-word greeting instead of saving as name/query
    const wake = parseDmAccessRequestInput('hi edgeexa');
    assert.equal(wake.complete, false);
    assert.deepEqual(wake.missing, ['name', 'email', 'query']);
    assert.equal(wake.ignoredWakeWord, true);

    // 6. Sequential 3-step replies
    const step1 = parseDmAccessRequestInput('Rahul Sharma');
    assert.equal(step1.complete, false);
    assert.deepEqual(step1.missing, ['email', 'query']);

    const step2 = parseDmAccessRequestInput('rahul@acme.com', step1.draft);
    assert.equal(step2.complete, false);
    assert.deepEqual(step2.missing, ['query']);

    const step3 = parseDmAccessRequestInput('Need 2 ServiceNow ITSM devs', step2.draft);
    assert.equal(step3.complete, true);
    assert.deepEqual(step3.missing, []);

    // 7. Unlabeled comma-separated values (including commas inside query, different orders, and personal email rejection)
    const csvStd = parseDmAccessRequestInput(
      'Rahul Sharma, rahul@company.com, Need 2 ITSM, ITOM developers',
    );
    assert.equal(csvStd.complete, true);
    assert.deepEqual(csvStd.draft, {
      name: 'Rahul Sharma',
      email: 'rahul@company.com',
      query: 'Need 2 ITSM, ITOM developers',
    });

    const csvEmailFirst = parseDmAccessRequestInput(
      'rahul@company.com, Rahul Sharma, Need 2 ITSM developers',
    );
    assert.equal(csvEmailFirst.complete, true);
    assert.equal(csvEmailFirst.draft.name, 'Rahul Sharma');
    assert.equal(csvEmailFirst.draft.email, 'rahul@company.com');
    assert.equal(csvEmailFirst.draft.query, 'Need 2 ITSM developers');

    const csvQueryFirst = parseDmAccessRequestInput(
      'Need 2 ITSM developers, rahul@company.com, Rahul Sharma',
    );
    assert.equal(csvQueryFirst.complete, true);
    assert.equal(csvQueryFirst.draft.name, 'Rahul Sharma');
    assert.equal(csvQueryFirst.draft.email, 'rahul@company.com');
    assert.equal(csvQueryFirst.draft.query, 'Need 2 ITSM developers');

    const csvDisposable = parseDmAccessRequestInput(
      'Rahul Sharma, rahul@yopmail.com, Need 2 ITSM developers',
    );
    assert.equal(csvDisposable.complete, false);
    assert.deepEqual(csvDisposable.missing, ['email']);
    assert.equal(csvDisposable.draft.name, 'Rahul Sharma');
    assert.equal(csvDisposable.draft.query, 'Need 2 ITSM developers');
    assert.equal(csvDisposable.rejectedEmailReason, 'disposable');

    const csvPartial = parseDmAccessRequestInput('Rahul Sharma, rahul@company.com');
    assert.equal(csvPartial.complete, false);
    assert.deepEqual(csvPartial.missing, ['query']);
    assert.equal(csvPartial.draft.name, 'Rahul Sharma');
    assert.equal(csvPartial.draft.email, 'rahul@company.com');
  });

  it('wakes DM on hi, hello, hey, and edgeexa without loosening group wake matching', () => {
    for (const msg of ['hi', 'Hi!', 'hii', 'hello', 'hey', 'hey there', 'hi I need ITSM 5 years', 'edgeexa', 'hi edgeexa']) {
      assert.equal(matchesDmWakeWord(msg, ['edgeexa', 'edgexa']), true, `expected DM wake: ${msg}`);
    }
    for (const msg of ['high', 'this', 'which', 'they', 'ok', 'bhai kahan ho', 'EMP-103', '']) {
      assert.equal(matchesDmWakeWord(msg, ['edgeexa', 'edgexa']), false, `expected DM ignore: ${msg}`);
    }
    // Groups must keep ignoring bare greetings.
    for (const msg of ['hi', 'hello', 'hey']) {
      assert.equal(matchesWakeWord(msg, ['edgeexa', 'edgexa']), false, `expected group ignore: ${msg}`);
    }

    const menuRes = handleBotMessage({
      session: null,
      text: 'hi',
      candidates: [],
      config: { wakeWords: ['edgeexa', 'edgexa'], dmTriggered: true, isGroupSession: false },
    });
    assert.equal(menuRes.ignore, undefined);
    assert.equal(menuRes.nextSession.state, 'MAIN_MENU');

    const pausedRes = handleBotMessage({
      session: {
        state: 'AWAITING_REQUIREMENT',
        pausedUntil: new Date(Date.now() + 60_000),
      },
      text: 'hello',
      candidates: [],
      config: { wakeWords: ['edgeexa', 'edgexa'], isGroupSession: false },
    });
    assert.equal(pausedRes.nextSession.state, 'AWAITING_REQUIREMENT');
    assert.match(pausedRes.replies[0].text, /Welcome back/i);
  });

  it('builds approval notification text for APPROVED and keeps PENDING/BLOCKED identical', () => {
    const approved = responseForDmApprovalStatus({ status: 'APPROVED' });
    assert.match(approved.text, /Your access has been approved/i);
    assert.match(approved.text, /send me \*Hi\* anytime to get started/i);

    const pending = responseForDmApprovalStatus({ status: 'PENDING' });
    const blocked = responseForDmApprovalStatus({ status: 'BLOCKED' });
    assert.equal(blocked.text, pending.text);
    assert.doesNotMatch(blocked.text, /\b(blocked|rejected|denied)\b/i);
  });

  it('caps DM session extensions to prevent repeated extending while leaving groups unchanged', () => {
    assert.equal(MAX_DM_SESSION_EXTENSIONS, 1);

    const first = handleBotMessage({
      session: { state: 'AWAITING_REQUIREMENT', warnedAt: new Date(), extendCount: 0 },
      text: '10',
      candidates: [],
      config: { wakeWords: ['edgeexa', 'edgexa'], isGroupSession: false },
    });
    assert.equal(first.extendSessionMinutes, 10);
    assert.equal(first.nextSession.extendCount, 1);
    assert.equal(first.preserveExpiry, undefined);

    const second = handleBotMessage({
      session: { ...first.nextSession, warnedAt: new Date() },
      text: '15',
      candidates: [],
      config: { wakeWords: ['edgeexa', 'edgexa'], isGroupSession: false },
    });
    assert.equal(second.extendSessionMinutes, undefined);
    assert.equal(second.preserveExpiry, true);
    assert.equal(second.preserveWarning, true);
    assert.equal(second.nextSession.extendCount, 1);
    assert.match(second.replies[0].text, /already been extended once/i);

    const invalidAfterCap = handleBotMessage({
      session: { ...first.nextSession, warnedAt: new Date() },
      text: 'extend 99',
      candidates: [],
      config: { wakeWords: ['edgeexa', 'edgexa'], isGroupSession: false },
    });
    assert.equal(invalidAfterCap.preserveExpiry, true);
    assert.match(invalidAfterCap.replies[0].text, /already been extended once/i);

    const groupSecond = handleBotMessage({
      session: { state: 'AWAITING_REQUIREMENT', warnedAt: new Date(), extendCount: 2 },
      text: '10',
      candidates: [],
      config: { wakeWords: ['edgeexa', 'edgexa'], isGroupSession: true, groupTriggered: true },
    });
    assert.equal(groupSecond.extendSessionMinutes, 10);
  });
});
