import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config({ quiet: true });

const booleanString = z
  .string()
  .optional()
  .transform((val) => {
    if (val === undefined || val === '') return undefined;
    return ['true', '1', 'yes'].includes(val.toLowerCase());
  });

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  MONGODB_URI: z.string().trim().default(''),
  CLOUDINARY_URL: z.string().trim().default(''),
  CLOUDINARY_FOLDER: z.string().trim().default('edgeexa/candidates'),
  ADMIN_USERNAME: z.string().trim().min(1).default('admin'),
  ADMIN_PASSWORD: z.string().default(''),
  SESSION_SECRET: z.string().default(''),
  WA_AUTH_DIR: z.string().trim().default('./auth_info'),
  WA_AUTO_START: booleanString.transform((v) => v ?? true),
  SHOW_NAME_IN_SUMMARY: booleanString.transform((v) => v ?? false),
  BOT_WAKE_WORDS: z.string().trim().default('edgeexa,edgexa'),
  SESSION_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(3600).default(120),
  SESSION_TIMEOUT_MESSAGE: z.string().trim().max(500).default(''),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  MAX_PROFILES_PER_SEARCH: z.coerce.number().int().min(1).max(10).default(5),
  REP_NAME: z.string().trim().default('EdgeExa Representative'),
  REP_ROLE: z.string().trim().default('Client Partnerships'),
  REP_PHONE: z.string().trim().default('+91-XXXXXXXXXX'),
  REP_EMAIL: z.string().trim().default('contact@edgeexa.example'),
  REP_HOURS: z.string().trim().default('Mon-Fri, 9:30 AM - 6:30 PM IST'),
  SMTP_HOST: z.string().trim().default('smtp.hostinger.com'),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
  SMTP_USER: z.string().trim().default(''),
  SMTP_PASS: z.string().default(''),
  EMAIL_RELAY_URL: z.string().trim().default(''),
  EMAIL_RELAY_SECRET: z.string().default(''),
  GMAIL_BRIDGE_URL: z.string().trim().default(''),
  GMAIL_BRIDGE_SECRET: z.string().default(''),
  GEMINI_API_KEY: z.string().trim().default(''),
  GEMINI_MODEL: z.string().trim().default('gemini-3.5-flash-lite'),
});

export function loadEnv(source = process.env) {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const data = parsed.data;

  // Fail closed in production when admin password or session secret is absent.
  if (data.NODE_ENV === 'production' && (!data.ADMIN_PASSWORD || data.ADMIN_PASSWORD.length < 10)) {
    throw new Error('ADMIN_PASSWORD must be set (at least 10 characters) when NODE_ENV=production.');
  }
  if (data.NODE_ENV === 'production' && (!data.SESSION_SECRET || data.SESSION_SECRET.length < 32)) {
    throw new Error('SESSION_SECRET must be set (at least 32 characters) when NODE_ENV=production.');
  }

  const hasNewRelay = Boolean(data.EMAIL_RELAY_URL || data.EMAIL_RELAY_SECRET);
  if (hasNewRelay && Boolean(data.EMAIL_RELAY_URL) !== Boolean(data.EMAIL_RELAY_SECRET)) {
    throw new Error('Set both EMAIL_RELAY_URL and EMAIL_RELAY_SECRET together (or leave both empty).');
  }
  if (!hasNewRelay && Boolean(data.GMAIL_BRIDGE_URL) !== Boolean(data.GMAIL_BRIDGE_SECRET)) {
    throw new Error('Set both GMAIL_BRIDGE_URL and GMAIL_BRIDGE_SECRET together (or leave both empty).');
  }
  const relayUrl = hasNewRelay ? data.EMAIL_RELAY_URL : data.GMAIL_BRIDGE_URL;
  const relaySecret = hasNewRelay ? data.EMAIL_RELAY_SECRET : data.GMAIL_BRIDGE_SECRET;
  const relayUrlVar = hasNewRelay ? 'EMAIL_RELAY_URL' : 'GMAIL_BRIDGE_URL';
  if (relayUrl && !relayUrl.startsWith('https://')) {
    throw new Error(`${relayUrlVar} must use https://.`);
  }

  // Generate an ephemeral CSPRNG secret in non-production when SESSION_SECRET is unset
  // (sessions invalidate cleanly on restart rather than using a hardcoded weak secret).
  const sessionSecret = data.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
  const wakeWords = [
    ...new Set(
      data.BOT_WAKE_WORDS.split(',')
        .map((w) => w.trim().toLowerCase().replace(/\s+/g, ' '))
        .filter(Boolean),
    ),
  ];
  const primaryWakeWord = wakeWords[0] || 'edgeexa';
  const sessionTimeoutMessage =
    data.SESSION_TIMEOUT_MESSAGE ||
    `⏱️ This session has expired due to inactivity. Thank you for connecting with *EdgeExa*. Send *${primaryWakeWord}* (or tag me in a group) anytime to begin again.`;
  const groupSessionTimeoutMessage =
    data.SESSION_TIMEOUT_MESSAGE ||
    '⏱️ This session has expired due to inactivity. Thank you for connecting with *EdgeExa*. Tag me in this group anytime to begin again.';

  return {
    port: data.PORT,
    nodeEnv: data.NODE_ENV,
    mongoUri: data.MONGODB_URI,
    cloudinaryUrl: data.CLOUDINARY_URL,
    cloudinaryFolder: data.CLOUDINARY_FOLDER,
    adminUsername: data.ADMIN_USERNAME,
    adminPassword: data.ADMIN_PASSWORD,
    sessionSecret,
    ephemeralSessionSecret: !data.SESSION_SECRET,
    waAuthDir: data.WA_AUTH_DIR,
    waAutoStart: data.WA_AUTO_START,
    showNameInSummary: data.SHOW_NAME_IN_SUMMARY,
    wakeWords: wakeWords.length > 0 ? wakeWords : ['edgeexa', 'edgexa'],
    sessionTimeoutSeconds: data.SESSION_TIMEOUT_SECONDS,
    sessionTimeoutMessage,
    groupSessionTimeoutMessage,
    sessionTtlHours: data.SESSION_TTL_HOURS,
    maxProfilesPerSearch: data.MAX_PROFILES_PER_SEARCH,
    rep: {
      name: data.REP_NAME,
      role: data.REP_ROLE,
      phone: data.REP_PHONE,
      email: data.REP_EMAIL,
      hours: data.REP_HOURS,
    },
    smtp: {
      host: data.SMTP_HOST,
      port: data.SMTP_PORT,
      user: data.SMTP_USER,
      pass: data.SMTP_PASS,
    },
    emailRelay: {
      url: relayUrl,
      secret: relaySecret,
    },
    gemini: {
      apiKey: data.GEMINI_API_KEY,
      model: data.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    },
  };
}
