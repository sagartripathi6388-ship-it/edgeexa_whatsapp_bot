import { Router } from 'express';
import {
  SESSION_COOKIE_NAME,
  createSessionToken,
  parseCookies,
  verifyCredentials,
  verifySessionToken,
} from '../middleware/auth.js';

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const LOGIN_MAX_TRACKED_IPS = 1000;

export function createAuthRouter(config) {
  const router = Router();
  const attemptsByIp = new Map();

  function getClientKey(req) {
    return String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 80);
  }

  function isRateLimited(ipKey, now) {
    const entry = attemptsByIp.get(ipKey);
    if (!entry) return 0;
    if (now >= entry.resetAt) {
      attemptsByIp.delete(ipKey);
      return 0;
    }
    if (entry.count >= LOGIN_MAX_ATTEMPTS) {
      return Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    }
    return 0;
  }

  function recordFailedAttempt(ipKey, now) {
    const entry = attemptsByIp.get(ipKey);
    if (!entry || now >= entry.resetAt) {
      if (attemptsByIp.size >= LOGIN_MAX_TRACKED_IPS && !attemptsByIp.has(ipKey)) {
        const oldest = attemptsByIp.keys().next().value;
        if (oldest !== undefined) attemptsByIp.delete(oldest);
      }
      attemptsByIp.set(ipKey, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
      return;
    }
    entry.count += 1;
  }

  router.get('/me', (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const session = verifySessionToken(cookies[SESSION_COOKIE_NAME], config.sessionSecret);
    if (!session || session.sub !== config.adminUsername) {
      return res.status(401).json({ authenticated: false });
    }
    return res.json({ authenticated: true, username: session.sub });
  });

  router.post('/login', (req, res) => {
    if (!config.adminPassword) {
      return res.status(503).json({
        error: 'ADMIN_PASSWORD is not configured on the server. Set it in .env and restart.',
      });
    }

    const now = Date.now();
    const ipKey = getClientKey(req);
    const retryAfterSec = isRateLimited(ipKey, now);
    if (retryAfterSec > 0) {
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: `Too many failed login attempts. Try again in ${retryAfterSec} seconds.`,
      });
    }

    const { username, password } = req.body || {};
    if (!verifyCredentials(username, password, config)) {
      recordFailedAttempt(ipKey, now);
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    attemptsByIp.delete(ipKey);
    const token = createSessionToken(config.adminUsername, config.sessionSecret);
    res.cookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.nodeEnv === 'production',
      maxAge: 12 * 60 * 60 * 1000,
      path: '/',
    });

    return res.json({ authenticated: true, username: config.adminUsername });
  });

  router.post('/logout', (req, res) => {
    res.clearCookie(SESSION_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.nodeEnv === 'production',
      path: '/',
    });
    return res.json({ ok: true });
  });

  return router;
}
