import { Router } from 'express';
import { getDbStatus } from '../config/db.js';
import { logger } from '../config/logger.js';
import {
  getRepresentativeContact,
  repContactSchema,
  saveRepresentativeContact,
} from '../config/settings.js';

export function createWhatsAppRouter(botManager, config) {
  const router = Router();

  router.get('/status', async (req, res) => {
    const rep = await getRepresentativeContact(config.rep);
    res.json({
      ...botManager.getStatus(),
      rep,
    });
  });

  router.get('/rep', async (req, res) => {
    const rep = await getRepresentativeContact(config.rep);
    res.json({ rep });
  });

  router.put('/rep', async (req, res) => {
    if (!getDbStatus().connected) {
      return res.status(503).json({
        error: 'MongoDB is not connected. Representative contact cannot be saved.',
      });
    }

    const parsed = repContactSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }

    try {
      const rep = await saveRepresentativeContact(parsed.data);
      return res.json({ rep });
    } catch (err) {
      logger.error({ err: err.message }, 'Failed to save representative contact');
      return res.status(500).json({ error: 'Failed to save representative contact.' });
    }
  });

  router.post('/connect', async (req, res) => {
    try {
      await botManager.start();
      res.json(botManager.getStatus());
    } catch (err) {
      logger.error({ err: err.message }, 'Failed to start WhatsApp client');
      res.status(500).json({ error: 'Failed to start WhatsApp connection' });
    }
  });

  router.post('/logout', async (req, res) => {
    try {
      await botManager.logout();
      res.json(botManager.getStatus());
    } catch (err) {
      logger.error({ err: err.message }, 'Failed to logout WhatsApp client');
      res.status(500).json({ error: 'Failed to log out WhatsApp session' });
    }
  });

  return router;
}
