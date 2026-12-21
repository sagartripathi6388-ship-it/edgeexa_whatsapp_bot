import crypto from 'node:crypto';

export const SESSION_COOKIE_NAME = 'edgeexa_admin_session';

function sha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

export function createSessionToken(username, secret, ttlMs = 12 * 60 * 60 * 1000) {
  const payload = Buffer.from(
    JSON.stringify({
      sub: username,
      exp: Date.now() + ttlMs,
      nonce: crypto.randomBytes(8).toString('hex'),
    }),
    'utf8',
  ).toString('base64url');

  const sig = crypto
    .createHmac('sha256', secret)
    .update(payload, 'utf8')
    .digest('base64url');

  return `${payload}.${sig}`;
}

export function verifySessionToken(token, secret) {
  if (typeof token !== 'string' || !secret) {
    return null;
  }

  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || dotIdx === token.length - 1 || token.indexOf('.', dotIdx + 1) !== -1) {
    return null;
  }

  const payload = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1);
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(payload, 'utf8')
    .digest('base64url');

  if (!safeEqual(providedSig, expectedSig)) {
    return null;
  }

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data?.sub || typeof data.exp !== 'number' || data.exp <= Date.now()) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

export function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return cookies;
  }
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

export function verifyCredentials(username, password, config) {
  if (!config.adminUsername || !config.adminPassword) {
    return false;
  }
  const userOk = safeEqual(String(username ?? ''), config.adminUsername);
  const passOk = safeEqual(String(password ?? ''), config.adminPassword);
  return userOk && passOk;
}

export function requireAuth(config) {
  return (req, res, next) => {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE_NAME];
    const session = verifySessionToken(token, config.sessionSecret);
    if (!session || session.sub !== config.adminUsername) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.adminUser = session.sub;
    return next();
  };
}

export function checkSameOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return next();
  }
  const origin = req.headers.origin;
  if (!origin) {
    return next();
  }
  try {
    const originUrl = new URL(origin);
    const requestHost = req.headers.host;
    if (!requestHost || originUrl.host !== requestHost) {
      return res.status(403).json({ error: 'Cross-origin request rejected' });
    }
  } catch {
    return res.status(403).json({ error: 'Invalid Origin header' });
  }
  return next();
}
