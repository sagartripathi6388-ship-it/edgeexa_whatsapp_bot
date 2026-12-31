import pino from 'pino';

const isProduction = process.env.NODE_ENV === 'production';

export const logger = pino({
  level: process.env.LOG_LEVEL || (isProduction ? 'info' : 'debug'),
  redact: {
    paths: [
      'MONGODB_URI',
      'CLOUDINARY_URL',
      'ADMIN_PASSWORD',
      'SESSION_SECRET',
      'SMTP_PASS',
      'EMAIL_RELAY_URL',
      'EMAIL_RELAY_SECRET',
      'GMAIL_BRIDGE_URL',
      'GMAIL_BRIDGE_SECRET',
      'req.headers.authorization',
      'req.headers.cookie',
      'password',
      'token',
    ],
    censor: '[REDACTED]',
  },
});

export const waLogger = logger.child({ component: 'baileys' });
waLogger.level = process.env.WA_LOG_LEVEL || 'warn';
