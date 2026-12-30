import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDmAccessQueryPromptReply,
  buildDmGroupChoiceReply,
  pickDmGroupOption,
  resolveDmAccess,
  resolveDmNotifyRecipients,
} from '../src/bot/dmGate.js';
import { dmSettingsSchema } from '../src/config/settings.js';
import { DmAccess } from '../src/models/DmAccess.js';
import { Lead } from '../src/models/Lead.js';
import { SESSION_STATES } from '../src/models/Session.js';
import { buildDmAccessRequestEmailContent } from '../src/services/mailer.js';

describe('DM access gating & edge cases', () => {
  const groupA = { jid: '111@g.us', name: 'Alpha Client Corp', enabled: true };
  const groupB = { jid: '222@g.us', name: 'Beta Systems Ltd', enabled: true };

  it('routes unknown numbers to query_gate when DM is restricted, and prevents duplicate pending emails', () => {
    assert.deepEqual(
      resolveDmAccess({ dmEnabled: false, dmAccessDoc: null, matchingGroups: [] }),
      { mode: 'query_gate', alreadyPending: false },
    );
    assert.deepEqual(
      resolveDmAccess({ dmEnabled: false, dmAccessDoc: { status: 'PENDING' }, matchingGroups: [] }),
      { mode: 'query_gate', alreadyPending: true },
    );
    const freshPrompt = buildDmAccessQueryPromptReply({ alreadyPending: false });
    assert.match(freshPrompt.text, /share your requirement or query/i);
    assert.doesNotMatch(freshPrompt.text, /Explore Bench Profiles/i);

    const pendingPrompt = buildDmAccessQueryPromptReply({ alreadyPending: true });
    assert.match(pendingPrompt.text, /already received your request/i);
  });

  it('auto-allows single-group members strictly scoped to that group, and prompts multi-group members to choose', () => {
    assert.deepEqual(
      resolveDmAccess({ dmEnabled: false, dmAccessDoc: null, matchingGroups: [groupA] }),
      { mode: 'group_scoped', groupConfig: groupA },
    );
    assert.deepEqual(
      resolveDmAccess({ dmEnabled: false, dmAccessDoc: null, matchingGroups: [groupA, groupB] }),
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

  it('respects BLOCKED override, custom-scoped APPROVED override, and open DM toggle', () => {
    assert.deepEqual(
      resolveDmAccess({
        dmEnabled: true,
        dmAccessDoc: { status: 'BLOCKED' },
        matchingGroups: [groupA],
      }),
      { mode: 'blocked' },
    );
    const customApproved = { status: 'APPROVED', showAllCandidates: false, assignedCandidateIds: ['EMP-101'] };
    assert.deepEqual(
      resolveDmAccess({
        dmEnabled: false,
        dmAccessDoc: customApproved,
        matchingGroups: [groupA, groupB],
      }),
      { mode: 'approved', dmAccessDoc: customApproved },
    );
    assert.deepEqual(
      resolveDmAccess({ dmEnabled: true, dmAccessDoc: null, matchingGroups: [] }),
      { mode: 'open' },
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
    assert.equal(dmSettingsSchema.parse({ dmEnabled: true, dmNotifyEmail: '' }).dmEnabled, true);
    assert.throws(() => dmSettingsSchema.parse({ dmEnabled: false, dmNotifyEmail: 'not-an-email' }));

    const email = buildDmAccessRequestEmailContent({
      requesterPhone: '+919876543210',
      requesterName: 'Test <User>',
      queryText: 'Need <script>alert(1)</script> ITSM',
    });
    assert.doesNotMatch(email.html, /<script>/);
    assert.match(email.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(email.html, /DM settings/);

    assert.ok(SESSION_STATES.includes('AWAITING_DM_ACCESS_QUERY'));
    assert.ok(SESSION_STATES.includes('AWAITING_DM_GROUP_CHOICE'));
    assert.ok(Lead.schema.path('type').enumValues.includes('DM_ACCESS_REQUEST'));
    assert.ok(DmAccess.schema.path('phoneDigits'));
  });
});
