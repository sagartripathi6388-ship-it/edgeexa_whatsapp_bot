import { Router } from 'express';
import {
  SESSION_COOKIE_NAME,
  createSessionToken,
  parseCookies,
  verifyCredentials,
  verifySessionToken,
} from '../middleware/auth.js';

export function createAuthRouter(config) {
  const router = Router();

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

    const { username, password } = req.body || {};
    if (!verifyCredentials(username, password, config)) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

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
