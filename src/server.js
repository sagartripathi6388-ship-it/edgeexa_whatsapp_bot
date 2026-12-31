import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WhatsAppBotManager } from './bot/whatsapp.js';
import { configureCloudinary, isCloudinaryConfigured } from './config/cloudinary.js';
import { connectDb, disconnectDb, getDbStatus } from './config/db.js';
import { loadEnv } from './config/env.js';
import { logger } from './config/logger.js';
import { checkSameOrigin, requireAuth } from './middleware/auth.js';
import { createAuthRouter } from './routes/auth.js';
import { createCandidatesRouter } from './routes/candidates.js';
import { createClientsRouter } from './routes/clients.js';
import { createDmSettingsRouter } from './routes/dmSettings.js';
import { createGroupsRouter } from './routes/groups.js';
import { createLeadsRouter } from './routes/leads.js';
import { createSpokespeopleRouter } from './routes/spokespeople.js';
import { createWhatsAppRouter } from './routes/whatsapp.js';
import { configureMailer, isMailerConfigured } from './services/mailer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '..', 'public');

async function bootstrap() {
  const config = loadEnv();

  if (!config.adminPassword) {
    logger.warn('ADMIN_PASSWORD is not set in .env; admin login will stay disabled until configured.');
  }
  if (config.ephemeralSessionSecret) {
    logger.warn('SESSION_SECRET is not set; using an ephemeral random secret (sessions reset on restart).');
  }

  configureCloudinary(config.cloudinaryUrl, config.cloudinaryFolder);
  configureMailer(config.smtp, config.emailRelay);

  if (config.mongoUri) {
    try {
      await connectDb(config.mongoUri);
    } catch (err) {
      // Keep the admin dashboard reachable so the operator can diagnose connectivity.
      logger.error({ err: err.message }, 'Initial MongoDB connection failed');
    }
  } else {
    logger.warn('MONGODB_URI is not set; add it to .env to enable candidate CRUD and bot storage.');
  }

  const botManager = new WhatsAppBotManager(config);

  const app = express();
  app.disable('x-powered-by');
  if (config.nodeEnv === 'production') {
    app.set('trust proxy', 1);
  }
  app.use(express.json({ limit: '1mb' }));

  // Baseline security headers
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: https://res.cloudinary.com https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self';",
    );
    next();
  });

  // Lightweight unauthenticated endpoint for UptimeRobot / keep-alive monitors.
  app.get('/ping', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      ok: true,
      status: 'alive',
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  app.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      db: getDbStatus(),
      cloudinaryConfigured: isCloudinaryConfigured(),
      mailerConfigured: isMailerConfigured(),
      whatsappStatus: botManager.getStatus().status,
      adminConfigured: Boolean(config.adminPassword),
    });
  });

  app.use('/api', checkSameOrigin);
  app.use('/api/auth', createAuthRouter(config));

  const authGate = requireAuth(config);
  app.use('/api/whatsapp', authGate, createWhatsAppRouter(botManager, config));
  app.use('/api/candidates', authGate, createCandidatesRouter(config));
  app.use('/api/clients', authGate, createClientsRouter());
  app.use('/api/dm-settings', authGate, createDmSettingsRouter(botManager));
  app.use('/api/groups', authGate, createGroupsRouter(botManager));
  app.use('/api/spokespeople', authGate, createSpokespeopleRouter(botManager));
  app.use('/api/leads', authGate, createLeadsRouter());

  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  app.use(express.static(publicDir));

  // Express 5 catch-all middleware for SPA navigation without deprecated '*' syntax.
  app.use((req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  // Central error handler — never expose internal stack traces.
  app.use((err, req, res, next) => {
    logger.error({ err: err.message, path: req.path }, 'Unhandled HTTP error');
    if (res.headersSent) return next(err);
    return res.status(err.status || 500).json({ error: 'Internal server error' });
  });

  const server = app.listen(config.port, () => {
    logger.info(`EdgeExa Admin Dashboard listening on http://localhost:${config.port}`);
  });

  if (config.waAutoStart) {
    botManager.start().catch((err) => {
      logger.error({ err: err.message }, 'WhatsApp auto-start failed');
    });
  }

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down gracefully');
    await botManager.stop();
    await new Promise((resolve) => server.close(resolve));
    await disconnectDb();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  logger.error({ err: err.message }, 'Fatal startup error');
  process.exit(1);
});
