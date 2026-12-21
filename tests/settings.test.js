import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mergeRepresentativeContact, repContactSchema } from '../src/config/settings.js';

describe('representative contact settings', () => {
  it('validates valid contact details including optional empty email', () => {
    const ok = repContactSchema.safeParse({
      name: 'Ananya Sharma',
      role: 'Client Partnerships',
      phone: '+91-9876543210',
      email: 'ananya@edgeexa.com',
      hours: 'Mon-Fri, 9:30 AM - 6:30 PM IST',
    });
    assert.equal(ok.success, true);

    const noEmail = repContactSchema.safeParse({
      name: 'Ananya Sharma',
      phone: '+91-9876543210',
      email: '',
    });
    assert.equal(noEmail.success, true);
  });

  it('rejects missing name/phone and invalid email', () => {
    assert.equal(repContactSchema.safeParse({ name: '', phone: '+91-123456' }).success, false);
    assert.equal(repContactSchema.safeParse({ name: 'Ananya', phone: '' }).success, false);
    assert.equal(
      repContactSchema.safeParse({ name: 'Ananya', phone: '+91-123456', email: 'not-an-email' }).success,
      false,
    );
  });

  it('falls back to env contact when DB doc is missing', () => {
    const fallback = {
      name: 'Default Rep',
      role: 'Support',
      phone: '+91-0000000000',
      email: 'default@edgeexa.example',
      hours: 'Mon-Fri',
    };
    assert.deepEqual(mergeRepresentativeContact(null, fallback), fallback);
    assert.deepEqual(
      mergeRepresentativeContact({ name: 'Live Rep', role: '', phone: '+91-9999999999', email: '', hours: '' }, fallback),
      { name: 'Live Rep', role: '', phone: '+91-9999999999', email: '', hours: '' },
    );
  });
});
