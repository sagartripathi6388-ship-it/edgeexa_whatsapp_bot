import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_PAUSE_MINUTES, getTimeGreeting, handleBotMessage } from '../src/bot/flow.js';
import { Session } from '../src/models/Session.js';

const candidates = Array.from({ length: 8 }, (_, idx) => ({
  candidateId: `EMP-${101 + idx}`,
  name: `Candidate ${idx + 1}`,
  platform: 'ServiceNow',
  title: 'ITSM Specialist',
  roleLabel: 'ServiceNow Specialist',
  modules: ['ITSM', 'CMDB'],
  experienceYearsMin: 5,
  serviceNowExperience: '5+ Years',
  availability: 'Immediate',
  location: 'Remote',
  active: true,
}));

describe('Session pause (10 min), timezone greetings, and non-destructive re-entry', () => {
  const activeMidSession = {
    state: 'AWAITING_NEXT_ACTION',
    requirement: { raw: '', platform: 'ServiceNow', modules: ['ITSM'], experienceMin: null, experienceMax: null, role: '' },
    matchedCandidateIds: candidates.map((c) => c.candidateId),
    snapshotPage: 1,
    selectedCandidateIds: ['EMP-105'],
    emailTargetIds: [],
    includeInterviewSlots: false,
    preferredInterviewSlot: '',
    wantsCalendarInvite: null,
    extraEmails: [],
    savedEmail: '',
    navHistory: [{ state: 'GROUP_MENU' }],
    pausedUntil: null,
    pendingResumeChoice: false,
  };

  it('computes timezone-aware greetings safely and falls back to Hello for multi-TZ/unknown codes', () => {
    // 2026-12-30 UTC offsets for IST (+05:30)
    assert.equal(getTimeGreeting({ phoneDigits: '919876543210', nowMs: Date.parse('2026-12-30T03:30:00Z') }), 'Good morning'); // 09:00 IST
    assert.equal(getTimeGreeting({ phoneDigits: '919876543210', nowMs: Date.parse('2026-12-30T08:30:00Z') }), 'Good afternoon'); // 14:00 IST
    assert.equal(getTimeGreeting({ phoneDigits: '919876543210', nowMs: Date.parse('2026-12-30T13:00:00Z') }), 'Good evening'); // 18:30 IST
    assert.equal(getTimeGreeting({ phoneDigits: '919876543210', nowMs: Date.parse('2026-12-30T17:30:00Z') }), 'Hello'); // 23:00 IST
    // UK GMT (UTC+0 in December)
    assert.equal(getTimeGreeting({ phoneDigits: '447700900123', nowMs: Date.parse('2026-12-30T09:00:00Z') }), 'Good morning');
    // Multi-TZ (+1) or missing phone safely returns Hello
    assert.equal(getTimeGreeting({ phoneDigits: '14155551234', nowMs: Date.parse('2026-12-30T15:00:00Z') }), 'Hello');
    assert.equal(getTimeGreeting({ phoneDigits: '', nowMs: Date.parse('2026-12-30T08:30:00Z') }), 'Hello');

    // Fresh session start greets with timezone-aware greeting in both Group & DM.
    const freshGroup = handleBotMessage({
      session: null,
      text: 'hi',
      candidates,
      config: { isGroupSession: true, groupTriggered: true, senderPhone: '919876543210', nowMs: Date.parse('2026-12-30T03:30:00Z') },
    });
    assert.match(freshGroup.replies[0].body, /Good morning! Welcome to \*EdgeExa\*/);
    const freshDm = handleBotMessage({
      session: null,
      text: 'hi edgeexa',
      candidates,
      config: { isGroupSession: false, wakeWords: ['edgeexa'], senderPhone: '919876543210', nowMs: Date.parse('2026-12-30T13:00:00Z') },
    });
    assert.match(freshDm.replies[0].body, /Good evening! Welcome to \*EdgeExa\*/);
  });

  it('pauses for 10 min preserving full state, and says Welcome back only when resuming from pause', () => {
    const nowMs = Date.parse('2026-12-30T08:30:00Z'); // 14:00 IST
    assert.equal(DEFAULT_PAUSE_MINUTES, 10);

    const paused = handleBotMessage({
      session: activeMidSession,
      text: '⏸️ Pause 10 min',
      candidates,
      config: { isGroupSession: true, groupTriggered: false, senderPhone: '919876543210', nowMs },
    });
    assert.equal(paused.pauseSessionMinutes, 10);
    assert.equal(paused.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(paused.nextSession.snapshotPage, 1);
    assert.deepEqual(paused.nextSession.matchedCandidateIds, activeMidSession.matchedCandidateIds);
    assert.equal(new Date(paused.nextSession.pausedUntil).getTime(), nowMs + 10 * 60 * 1000);
    assert.deepEqual(
      paused.replies[0].buttons.map((b) => b.id),
      ['resume', 'end'],
    );

    // Paused -> hi @bot -> Welcome back + exact step
    const resumedGroup = handleBotMessage({
      session: paused.nextSession,
      text: 'hi',
      candidates,
      config: { isGroupSession: true, groupTriggered: true, senderPhone: '919876543210', nowMs: nowMs + 6 * 60 * 1000 },
    });
    assert.equal(resumedGroup.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(resumedGroup.nextSession.snapshotPage, 1);
    assert.equal(resumedGroup.nextSession.pausedUntil, null);
    assert.match(resumedGroup.replies[0].body || resumedGroup.replies[0].text, /Welcome back/i);

    // Paused -> hi edgeexa in DM -> Welcome back + exact step
    const resumedDm = handleBotMessage({
      session: paused.nextSession,
      text: 'hi edgeexa',
      candidates,
      config: { isGroupSession: false, wakeWords: ['edgeexa', 'edgexa'], senderPhone: '919876543210', nowMs: nowMs + 6 * 60 * 1000 },
    });
    assert.equal(resumedDm.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(resumedDm.nextSession.snapshotPage, 1);
    assert.equal(resumedDm.nextSession.pausedUntil, null);
    assert.match(resumedDm.replies[0].body || resumedDm.replies[0].text, /Welcome back/i);
  });

  it('greets by timezone and reminds user of their current step when active (unpaused) without saying Welcome back', () => {
    const afternoonIst = Date.parse('2026-12-30T08:30:00Z'); // 14:00 IST

    const dmReentry = handleBotMessage({
      session: activeMidSession,
      text: 'hi edgeexa',
      candidates,
      config: { isGroupSession: false, wakeWords: ['edgeexa', 'edgexa'], senderPhone: '919876543210', nowMs: afternoonIst },
    });
    assert.equal(dmReentry.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(dmReentry.nextSession.snapshotPage, 1);
    assert.equal(dmReentry.nextSession.pausedUntil, null);
    const dmHeader = dmReentry.replies[0].body || dmReentry.replies[0].text;
    assert.match(dmHeader, /Good afternoon/i);
    assert.match(dmHeader, /Profile Selection/i);
    assert.doesNotMatch(dmHeader, /Welcome back/i);

    const groupReentry = handleBotMessage({
      session: activeMidSession,
      text: 'hi',
      candidates,
      config: { isGroupSession: true, groupTriggered: true, senderPhone: '919876543210', nowMs: afternoonIst },
    });
    assert.equal(groupReentry.nextSession.state, 'AWAITING_NEXT_ACTION');
    assert.equal(groupReentry.nextSession.snapshotPage, 1);
    const grpHeader = groupReentry.replies[0].body || groupReentry.replies[0].text;
    assert.match(grpHeader, /Good afternoon/i);
    assert.match(grpHeader, /Profile Selection/i);
    assert.doesNotMatch(grpHeader, /Welcome back/i);

    // Explicit restart command still works anytime.
    const restarted = handleBotMessage({
      session: activeMidSession,
      text: 'restart',
      candidates,
      config: { isGroupSession: true, groupTriggered: true },
    });
    assert.equal(restarted.nextSession.state, 'GROUP_MENU');
    assert.equal(restarted.nextSession.snapshotPage, 0);

    assert.ok(Session.schema.path('pausedUntil'));
    assert.ok(Session.schema.path('pendingResumeChoice'));
  });
});
