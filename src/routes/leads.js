import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { getDbStatus } from '../config/db.js';
import { LEAD_STATUSES, LEAD_TYPES, Lead } from '../models/Lead.js';

const updateLeadSchema = z.object({
  status: z.enum(LEAD_STATUSES).optional(),
  notes: z.string().trim().max(1000).optional(),
});

export function createLeadsRouter() {
  const router = Router();

  router.use((req, res, next) => {
    if (!getDbStatus().connected) {
      return res.status(503).json({ error: 'MongoDB is not connected. Set MONGODB_URI in .env.' });
    }
    return next();
  });

  router.get('/', async (req, res) => {
    const filter = {};
    if (typeof req.query.type === 'string' && LEAD_TYPES.includes(req.query.type)) {
      filter.type = req.query.type;
    }
    if (typeof req.query.status === 'string' && LEAD_STATUSES.includes(req.query.status)) {
      filter.status = req.query.status;
    }

    const leads = await Lead.find(filter).sort({ createdAt: -1 }).limit(200).lean();
    res.json({ leads });
  });

  router.patch('/:id', async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid lead ID.' });
    }

    const parsed = updateLeadSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid update payload.' });
    }

    const updated = await Lead.findByIdAndUpdate(
      id,
      { $set: parsed.data },
      { returnDocument: 'after', runValidators: true },
    ).lean();

    if (!updated) {
      return res.status(404).json({ error: 'Lead not found.' });
    }

    return res.json({ lead: updated });
  });

  return router;
}
