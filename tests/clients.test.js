import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { handleBotMessage } from '../src/bot/flow.js';
import { formatPhoneDisplay, normalizePhoneDigits } from '../src/config/phone.js';
import { parseClientsCsv } from '../src/routes/clients.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const candidates = JSON.parse(
  await fs.readFile(path.resolve(__dirname, '..', 'candidates.json'), 'utf8'),
);

const baseConfig = {
  rep: { name: 'Rep', role: '', phone: '+91-9000000000', email: '', hours: '' },
  wakeWords: ['edgeexa', 'edgexa'],
  showNameInSummary: false,
  maxProfilesPerSearch: 5,
  groupTriggered: true,
  isGroupSession: true,
  groupName: 'Client A',
};

describe('phone normalization', () => {
  it('normalizes Indian and international WhatsApp numbers consistently', () => {
    assert.equal(normalizePhoneDigits('+91 82996-30937'), '918299630937');
    assert.equal(normalizePhoneDigits('8299630937'), '918299630937');
    assert.equal(normalizePhoneDigits('08299630937'), '918299630937');
    assert.equal(normalizePhoneDigits('00918299630937'), '918299630937');
    assert.equal(normalizePhoneDigits('918299630937@s.whatsapp.net'), '918299630937');
    assert.equal(formatPhoneDisplay('8299630937'), '+918299630937');
    assert.equal(normalizePhoneDigits('12345'), '');
  });
});

describe('parseClientsCsv', () => {
  it('parses valid rows with header, quotes, and reports invalid rows cleanly', () => {
    const csv = [
      'phone,email,name',
      '+91 98765-43210,HR@Acme.com,"Acme, HR"',
      '8299630937,sagar@example.com,Sagar',
      'badphone,no@example.com,Bad',
      '9999988888,not-an-email,BadEmail',
    ].join('\n');

    const { valid, errors } = parseClientsCsv(csv);
    assert.equal(valid.length, 2);
    assert.equal(valid[0].phoneDigits, '919876543210');
    assert.equal(valid[0].email, 'hr@acme.com');
    assert.equal(valid[0].name, 'Acme, HR');
    assert.equal(valid[1].phoneDigits, '918299630937');
    assert.equal(errors.length, 2);
  });
});

describe('saved client email confirmation flow', () => {
  it('asks for confirmation when savedClientEmail exists and uses it on reply 1', () => {
    const cfg = { ...baseConfig, savedClientEmail: 'hr@acme.com' };
    const confirmStep = handleBotMessage({
      session: {
        state: 'AWAITING_INTERVIEW_PROMPT',
        requirement: {},
        matchedCandidateIds: ['EMP-101'],
        selectedCandidateIds: ['EMP-101'],
      },
      text: '2',
      candidates,
      config: cfg,
    });
    assert.equal(confirmStep.nextSession.state, 'AWAITING_EMAIL_CONFIRM');
    assert.equal(confirmStep.nextSession.savedEmail, 'hr@acme.com');
    assert.match(confirmStep.replies[0].text, /hr@acme\.com/);

    const accepted = handleBotMessage({
      session: confirmStep.nextSession,
      text: '1',
      candidates,
      config: cfg,
    });
    assert.equal(accepted.nextSession.state, 'AWAITING_EXTRA_EMAILS');
    assert.equal(accepted.nextSession.savedEmail, 'hr@acme.com');

    const notes = handleBotMessage({
      session: accepted.nextSession,
      text: 'skip',
      candidates,
      config: cfg,
    });
    assert.equal(notes.nextSession.state, 'AWAITING_SPECIFIC_INSTRUCTIONS');

    const sent = handleBotMessage({
      session: notes.nextSession,
      text: 'none',
      candidates,
      config: cfg,
    });
    assert.equal(sent.nextSession.state, 'NEW');
    assert.equal(sent.emailAction.to, 'hr@acme.com');
    assert.deepEqual(sent.emailAction.extraEmails, []);
    assert.equal(sent.emailAction.specificInstructions, '');
    assert.deepEqual(sent.emailAction.candidateIds, ['EMP-101']);
  });

  it('lets user switch to a different email or type a new email directly', () => {
    const confirmSession = {
      state: 'AWAITING_EMAIL_CONFIRM',
      requirement: {},
      matchedCandidateIds: ['EMP-101'],
      selectedCandidateIds: ['EMP-101'],
      emailTargetIds: ['EMP-101'],
      includeInterviewSlots: true,
      preferredInterviewSlot: 'Tomorrow 3 PM',
      savedEmail: 'old@acme.com',
    };

    const switchStep = handleBotMessage({
      session: confirmSession,
      text: '2',
      candidates,
      config: baseConfig,
    });
    assert.equal(switchStep.nextSession.state, 'AWAITING_EMAIL');

    const directNew = handleBotMessage({
      session: confirmSession,
      text: 'new@acme.com',
      candidates,
      config: baseConfig,
    });
    assert.equal(directNew.nextSession.state, 'AWAITING_EXTRA_EMAILS');
    assert.equal(directNew.nextSession.savedEmail, 'new@acme.com');

    const notesStep = handleBotMessage({
      session: directNew.nextSession,
      text: 'lead@acme.com, mgr@acme.com',
      candidates,
      config: baseConfig,
    });
    assert.equal(notesStep.nextSession.state, 'AWAITING_SPECIFIC_INSTRUCTIONS');

    const withExtra = handleBotMessage({
      session: notesStep.nextSession,
      text: 'Please share billing rates over call',
      candidates,
      config: baseConfig,
    });
    assert.equal(withExtra.nextSession.state, 'NEW');
    assert.equal(withExtra.emailAction.to, 'new@acme.com');
    assert.deepEqual(withExtra.emailAction.extraEmails, ['lead@acme.com', 'mgr@acme.com']);
    assert.equal(withExtra.emailAction.preferredInterviewSlot, 'Tomorrow 3 PM');
    assert.equal(withExtra.emailAction.specificInstructions, 'Please share billing rates over call');
  });

  it('goes straight to AWAITING_EMAIL when no saved email exists', () => {
    const step = handleBotMessage({
      session: {
        state: 'AWAITING_INTERVIEW_PROMPT',
        requirement: {},
        matchedCandidateIds: ['EMP-101'],
        selectedCandidateIds: ['EMP-101'],
      },
      text: '2',
      candidates,
      config: { ...baseConfig, savedClientEmail: '' },
    });
    assert.equal(step.nextSession.state, 'AWAITING_EMAIL');
  });
});
