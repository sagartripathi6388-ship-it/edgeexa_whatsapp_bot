import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { buildEmailOtpPromptReply } from '../src/bot/dmGate.js';
import { handleBotMessage } from '../src/bot/flow.js';
import { SESSION_STATES } from '../src/models/Session.js';
import {
  OTP_MAX_SENDS_PER_HOUR,
  OTP_RESEND_COOLDOWN_MS,
  OTP_SEND_WINDOW_MS,
  evaluateOtpSendLimit,
  extractOtpCode,
  generateOtpCode,
  generateOtpSalt,
  hashOtp,
  verifyOtpHash,
} from '../src/services/emailOtp.js';
import {
  checkEmailSync,
  clearEmailDnsCache,
  validateEmailForOtp,
} from '../src/services/emailValidator.js';
import { buildOtpEmailContent } from '../src/services/mailer.js';

describe('emailValidator sync & DNS checks', () => {
  beforeEach(() => {
    clearEmailDnsCache();
  });

  it('allows valid work and personal emails while blocking invalid, fake, and disposable emails', () => {
    for (const ok of ['sagar@gmail.com', 'rahul@edgeexa.com', 'john.doe+work@acme.co.uk']) {
      const res = checkEmailSync(ok);
      assert.equal(res.ok, true, `expected allowed: ${ok}`);
    }

    for (const bad of ['not-an-email', 'a..b@acme.com', '.abc@acme.com', 'abc@domain.c', 'abc@-bad.com', 'a b@acme.com']) {
      const res = checkEmailSync(bad);
      assert.equal(res.ok, false, `expected invalid: ${bad}`);
      assert.equal(res.reason, 'invalid', `expected invalid reason for: ${bad}`);
    }

    for (const fake of [
      'rahul@example.com',
      'user@test.com',
      'user@sub.invalid',
      'user@foo.localhost',
      'test@acme.com',
      'fake@gmail.com',
      'noreply@acme.com',
      '1234@acme.com',
    ]) {
      const res = checkEmailSync(fake);
      assert.equal(res.ok, false, `expected fake blocked: ${fake}`);
      assert.equal(res.reason, 'fake', `expected fake reason for: ${fake}`);
    }

    for (const temp of [
      'abc@mailinator.com',
      'abc@sub.mailinator.com',
      'abc@yopmail.com',
      'abc@10minutemail.com',
      'abc@guerrillamail.com',
      'abc@temp-mail.org',
      'abc@trashmail.com',
      'abc@maildrop.cc',
    ]) {
      const res = checkEmailSync(temp);
      assert.equal(res.ok, false, `expected disposable blocked: ${temp}`);
      assert.equal(res.reason, 'disposable', `expected disposable reason for: ${temp}`);
    }
  });

  it('detects dead domains via MX / Null MX / A-AAAA fallback and fails open on transient DNS timeouts', async () => {
    // Active MX
    const active = await validateEmailForOtp('rahul@good-mx.org', {
      dnsResolver: {
        resolveMx: async () => [{ exchange: 'mx.good-mx.org', priority: 10 }],
      },
      useCache: false,
    });
    assert.equal(active.ok, true);

    // RFC 7505 Null MX
    const nullMx = await validateEmailForOtp('rahul@null-mx.org', {
      dnsResolver: {
        resolveMx: async () => [{ exchange: '', priority: 0 }],
      },
      useCache: false,
    });
    assert.equal(nullMx.ok, false);
    assert.equal(nullMx.reason, 'dead');

    // ENOTFOUND
    const nx = await validateEmailForOtp('rahul@no-such-domain-12345.org', {
      dnsResolver: {
        resolveMx: async () => {
          throw Object.assign(new Error('NX'), { code: 'ENOTFOUND' });
        },
      },
      useCache: false,
    });
    assert.equal(nx.ok, false);
    assert.equal(nx.reason, 'dead');

    // ENODATA with A fallback
    const implicitMx = await validateEmailForOtp('rahul@a-only.org', {
      dnsResolver: {
        resolveMx: async () => {
          throw Object.assign(new Error('No MX'), { code: 'ENODATA' });
        },
        resolve4: async () => ['1.2.3.4'],
        resolve6: async () => {
          throw Object.assign(new Error('No AAAA'), { code: 'ENODATA' });
        },
      },
      useCache: false,
    });
    assert.equal(implicitMx.ok, true);

    // ENODATA with no A or AAAA -> dead
    const noMail = await validateEmailForOtp('rahul@dead-a.org', {
      dnsResolver: {
        resolveMx: async () => {
          throw Object.assign(new Error('No MX'), { code: 'ENODATA' });
        },
        resolve4: async () => {
          throw Object.assign(new Error('No A'), { code: 'ENODATA' });
        },
        resolve6: async () => {
          throw Object.assign(new Error('No AAAA'), { code: 'ENODATA' });
        },
      },
      useCache: false,
    });
    assert.equal(noMail.ok, false);
    assert.equal(noMail.reason, 'dead');

    // Transient DNS timeout -> fail open to Email OTP
    const timeoutRes = await validateEmailForOtp('rahul@slow-dns.org', {
      dnsResolver: {
        resolveMx: async () => {
          throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' });
        },
      },
      useCache: false,
    });
    assert.equal(timeoutRes.ok, true);
    assert.equal(timeoutRes.dnsWarning, true);
  });
});

describe('emailOtp generation, hashing, extraction, and rate limits', () => {
  it('generates 6-digit OTPs, hashes with salted HMAC-SHA256, and verifies safely', () => {
    const otp = generateOtpCode();
    assert.match(otp, /^\d{6}$/);
    const salt = generateOtpSalt();
    const hash = hashOtp(otp, salt, 'test-secret');
    assert.notEqual(hash, otp);
    assert.equal(verifyOtpHash(otp, salt, hash, 'test-secret'), true);
    assert.equal(verifyOtpHash('000000', salt, hash, 'test-secret'), otp === '000000');
    assert.equal(verifyOtpHash(otp, salt, hash, 'wrong-secret'), false);
  });

  it('extracts valid 6-digit codes cleanly and rejects noise', () => {
    assert.equal(extractOtpCode('123456'), '123456');
    assert.equal(extractOtpCode('123 456'), '123456');
    assert.equal(extractOtpCode('123-456'), '123456');
    assert.equal(extractOtpCode('otp 654321'), '654321');
    assert.equal(extractOtpCode('Code: 987 654'), '987654');
    assert.equal(extractOtpCode('12345'), '');
    assert.equal(extractOtpCode('1234567'), '');
    assert.equal(extractOtpCode('call me at 123456 tomorrow'), '');
  });

  it('enforces 60s resend cooldown and 5 sends/hour rolling window', () => {
    const t0 = Date.parse('2027-01-01T10:00:00Z');
    assert.equal(evaluateOtpSendLimit(null, t0).allowed, true);

    const cooling = evaluateOtpSendLimit(
      { lastSentAt: new Date(t0 - 15_000), sendTimestamps: [new Date(t0 - 15_000)] },
      t0,
    );
    assert.equal(cooling.allowed, false);
    assert.equal(cooling.reason, 'cooldown');
    assert.equal(cooling.waitSeconds, 45);

    const afterCooldown = evaluateOtpSendLimit(
      {
        lastSentAt: new Date(t0 - OTP_RESEND_COOLDOWN_MS),
        sendTimestamps: [new Date(t0 - OTP_RESEND_COOLDOWN_MS)],
      },
      t0,
    );
    assert.equal(afterCooldown.allowed, true);

    const fiveRecent = Array.from(
      { length: OTP_MAX_SENDS_PER_HOUR },
      (_, idx) => new Date(t0 - (idx + 2) * 60_000),
    );
    const capped = evaluateOtpSendLimit(
      { lastSentAt: new Date(t0 - 120_000), sendTimestamps: fiveRecent },
      t0,
    );
    assert.equal(capped.allowed, false);
    assert.equal(capped.reason, 'hourly_limit');

    const expiredWindow = evaluateOtpSendLimit(
      {
        lastSentAt: new Date(t0 - OTP_SEND_WINDOW_MS - 1000),
        sendTimestamps: fiveRecent.map((d) => new Date(d.getTime() - OTP_SEND_WINDOW_MS)),
      },
      t0,
    );
    assert.equal(expiredWindow.allowed, true);
  });

  it('builds branded OTP email template and OTP session prompts', () => {
    assert.ok(SESSION_STATES.includes('AWAITING_DM_ACCESS_OTP'));
    assert.ok(SESSION_STATES.includes('AWAITING_EMAIL_OTP'));
    assert.equal(SESSION_STATES.includes('AWAITING_EXTRA_EMAIL_OTP'), false);

    const mail = buildOtpEmailContent({ otp: '482910', expiresMinutes: 10 });
    assert.match(mail.subject, /482910/);
    assert.match(mail.text, /482910/);
    assert.match(mail.text, /10 minutes/);
    assert.match(mail.html, /482 910/);
    assert.match(mail.html, /<strong>10 minutes<\/strong>/);

    const dmPrompt = buildEmailOtpPromptReply({ email: 'sagar@gmail.com', purpose: 'dm_access' });
    assert.equal(dmPrompt.type, 'text');
    assert.match(dmPrompt.text, /OTP has been emailed to/i);
    assert.match(dmPrompt.text, /valid for \*10 minutes\* only/i);
    assert.match(dmPrompt.text, /\*resend\*/i);
    assert.match(dmPrompt.text, /\*change\*/i);
    assert.match(dmPrompt.text, /\*end\*/i);
    assert.doesNotMatch(dmPrompt.text, /\*back\*/i);

    const primaryPrompt = buildEmailOtpPromptReply({ email: 'hr@acme.com', purpose: 'primary' });
    assert.equal(primaryPrompt.type, 'text');
    assert.match(primaryPrompt.text, /\*back\*/i);
    assert.match(primaryPrompt.text, /\*menu\*/i);
  });

  it('blocks fake and disposable emails directly in flow email steps while allowing valid Gmail', () => {
    const tempPrimary = handleBotMessage({
      session: { state: 'AWAITING_EMAIL', emailTargetIds: ['EMP-101'] },
      text: 'abc@mailinator.com',
      candidates: [],
      config: { wakeWords: ['edgeexa'] },
    });
    assert.equal(tempPrimary.nextSession.state, 'AWAITING_EMAIL');
    assert.match(tempPrimary.replies[0].body, /Temporary\/disposable/i);

    const fakePrimary = handleBotMessage({
      session: { state: 'AWAITING_EMAIL', emailTargetIds: ['EMP-101'] },
      text: 'test@acme.com',
      candidates: [],
      config: { wakeWords: ['edgeexa'] },
    });
    assert.equal(fakePrimary.nextSession.state, 'AWAITING_EMAIL');
    assert.match(fakePrimary.replies[0].body, /Fake or placeholder/i);

    const validGmail = handleBotMessage({
      session: { state: 'AWAITING_EMAIL', emailTargetIds: ['EMP-101'] },
      text: 'sagar@gmail.com',
      candidates: [],
      config: { wakeWords: ['edgeexa'] },
    });
    assert.equal(validGmail.nextSession.state, 'AWAITING_EXTRA_EMAILS');
    assert.equal(validGmail.nextSession.savedEmail, 'sagar@gmail.com');

    const badCc = handleBotMessage({
      session: { state: 'AWAITING_EXTRA_EMAILS', savedEmail: 'sagar@gmail.com', emailTargetIds: ['EMP-101'] },
      text: 'hr@yopmail.com',
      candidates: [],
      config: { wakeWords: ['edgeexa'] },
    });
    assert.equal(badCc.nextSession.state, 'AWAITING_EXTRA_EMAILS');
    assert.match(badCc.replies[0].body, /Temporary\/disposable/i);
  });
});
