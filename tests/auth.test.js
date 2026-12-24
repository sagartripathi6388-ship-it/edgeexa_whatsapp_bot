import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadEnv } from '../src/config/env.js';
import {
  createSessionToken,
  parseCookies,
  verifyCredentials,
  verifySessionToken,
} from '../src/middleware/auth.js';

describe('auth helpers', () => {
  const secret = 'a-very-long-test-session-secret-0123456789abcdef';

  it('creates and verifies valid session tokens and rejects tampering', () => {
    const token = createSessionToken('admin', secret, 60_000);
    const verified = verifySessionToken(token, secret);
    assert.equal(verified.sub, 'admin');

    assert.equal(verifySessionToken(`${token}x`, secret), null);
    assert.equal(verifySessionToken(token, 'different-secret'), null);
    assert.equal(verifySessionToken('malformed', secret), null);
  });

  it('rejects expired session tokens', () => {
    const expired = createSessionToken('admin', secret, -1000);
    assert.equal(verifySessionToken(expired, secret), null);
  });

  it('verifies credentials strictly and fails closed when password unset', () => {
    const cfg = { adminUsername: 'admin', adminPassword: 'strong-password-123' };
    assert.equal(verifyCredentials('admin', 'strong-password-123', cfg), true);
    assert.equal(verifyCredentials('admin', 'wrong', cfg), false);
    assert.equal(verifyCredentials('other', 'strong-password-123', cfg), false);
    assert.equal(verifyCredentials('admin', '', { adminUsername: 'admin', adminPassword: '' }), false);
  });

  it('parses cookies cleanly', () => {
    const cookies = parseCookies('foo=bar; edgeexa_admin_session=abc.def; empty=');
    assert.equal(cookies.foo, 'bar');
    assert.equal(cookies.edgeexa_admin_session, 'abc.def');
    assert.equal(cookies.empty, '');
  });
});

describe('env validation', () => {
  it('enforces strong secrets in production', () => {
    assert.throws(() => loadEnv({ NODE_ENV: 'production' }), /ADMIN_PASSWORD/);
    assert.throws(
      () => loadEnv({ NODE_ENV: 'production', ADMIN_PASSWORD: 'long-enough-password' }),
      /SESSION_SECRET/,
    );
  });

  it('parses defaults cleanly in development', () => {
    const cfg = loadEnv({ NODE_ENV: 'development', WA_AUTO_START: '', SHOW_NAME_IN_SUMMARY: 'true' });
    assert.equal(cfg.port, 3000);
    assert.equal(cfg.waAutoStart, true);
    assert.equal(cfg.showNameInSummary, true);
    assert.deepEqual(cfg.wakeWords, ['edgeexa', 'edgexa']);
    assert.equal(cfg.sessionTimeoutSeconds, 120);
    assert.match(cfg.sessionTimeoutMessage, /Thank you for connecting with \*?EdgeExa\*?/i);
    assert.equal(cfg.ephemeralSessionSecret, true);
    assert.ok(cfg.sessionSecret.length >= 64);
  });
});
