/**
 * Pure Email OTP generation, salted HMAC hashing, timing-safe comparison,
 * code extraction, and resend rate-limit checks.
 */
import crypto from 'node:crypto';

export const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const OTP_TTL_MINUTES = 10;
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_SEND_WINDOW_MS = 60 * 60 * 1000; // 1 hour
export const OTP_MAX_SENDS_PER_HOUR = 5;

export function generateOtpCode() {
  return String(crypto.randomInt(100000, 1000000));
}

export function generateOtpSalt() {
  return crypto.randomBytes(16).toString('hex');
}

export function hashOtp(code, salt, secret) {
  const cleanCode = String(code || '').trim();
  const cleanSalt = String(salt || '').trim();
  const key = String(secret || 'edgeexa-otp-dev-fallback');
  return crypto.createHmac('sha256', key).update(`${cleanSalt}:${cleanCode}`).digest('hex');
}

export function verifyOtpHash(code, salt, expectedHash, secret) {
  if (!expectedHash || typeof expectedHash !== 'string') return false;
  const candidate = hashOtp(code, salt, secret);
  const a = Buffer.from(candidate, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Extracts a 6-digit OTP when the user replies with a bare code ("123456"),
 * spaced code ("123 456"), or prefixed code ("otp 123456" / "code: 123456").
 */
export function extractOtpCode(text) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  const match = clean.match(/^(?:(?:otp|code|pin)\s*[:\-]?\s*)?(\d{3})[\s\-]?(\d{3})$/i);
  return match ? `${match[1]}${match[2]}` : '';
}

/**
 * Checks whether another OTP email can be sent to this (phoneDigits, email) pair.
 * Enforces both a 60-second cooldown and a rolling 5-sends-per-hour ceiling.
 */
export function evaluateOtpSendLimit(existingDoc, nowMs = Date.now()) {
  const lastSentMs = existingDoc?.lastSentAt ? new Date(existingDoc.lastSentAt).getTime() : 0;
  if (lastSentMs && nowMs - lastSentMs < OTP_RESEND_COOLDOWN_MS) {
    const waitSeconds = Math.max(1, Math.ceil((OTP_RESEND_COOLDOWN_MS - (nowMs - lastSentMs)) / 1000));
    return {
      allowed: false,
      reason: 'cooldown',
      waitSeconds,
      recentTimestamps: Array.isArray(existingDoc?.sendTimestamps)
        ? existingDoc.sendTimestamps
            .map((d) => new Date(d).getTime())
            .filter((ts) => Number.isFinite(ts) && nowMs - ts < OTP_SEND_WINDOW_MS)
        : [],
    };
  }

  const recentTimestamps = (Array.isArray(existingDoc?.sendTimestamps) ? existingDoc.sendTimestamps : [])
    .map((d) => new Date(d).getTime())
    .filter((ts) => Number.isFinite(ts) && nowMs - ts < OTP_SEND_WINDOW_MS);

  if (recentTimestamps.length >= OTP_MAX_SENDS_PER_HOUR) {
    const oldestMs = Math.min(...recentTimestamps);
    const waitMinutes = Math.max(1, Math.ceil((OTP_SEND_WINDOW_MS - (nowMs - oldestMs)) / 60_000));
    return {
      allowed: false,
      reason: 'hourly_limit',
      waitMinutes,
      recentTimestamps,
    };
  }

  return {
    allowed: true,
    recentTimestamps,
  };
}
