import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { getDbStatus } from '../config/db.js';
import { logger } from '../config/logger.js';
import { GroupConfig } from '../models/GroupConfig.js';
import { Spokesperson } from '../models/Spokesperson.js';
import { isValidEmail } from '../services/mailer.js';

const spokespersonSchema = z.object({
  name: z.string().trim().min(2, 'Name is required').max(120),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(160)
    .refine((v) => isValidEmail(v), { message: 'Valid email address is required' }),
  phone: z.string().trim().max(40).default(''),
  active: z.boolean().default(true),
});

export function createSpokespeopleRouter() {
  const router = Router();

  router.use((req, res, next) => {
    if (!getDbStatus().connected) {
      return res.status(503).json({ error: 'MongoDB is not connected.' });
    }
    return next();
  });

  router.get('/', async (req, res) => {
    const [spokespeople, groupCounts] = await Promise.all([
      Spokesperson.find().sort({ name: 1 }).lean(),
      GroupConfig.aggregate([
        { $match: { spokespersonId: { $ne: null } } },
        { $group: { _id: '$spokespersonId', count: { $sum: 1 } } },
      ]),
    ]);
    const countMap = new Map(groupCounts.map((row) => [String(row._id), row.count]));
    return res.json({
      spokespeople: spokespeople.map((sp) => ({
        ...sp,
        assignedGroupCount: countMap.get(String(sp._id)) || 0,
      })),
    });
  });

  router.post('/', async (req, res) => {
    const parsed = spokespersonSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }

    try {
      const created = await Spokesperson.create(parsed.data);
      return res.status(201).json({ spokesperson: created });
    } catch (err) {
      if (err?.code === 11000) {
        return res.status(409).json({ error: `A spokesperson with email ${parsed.data.email} already exists.` });
      }
      logger.error({ err: err.message }, 'Failed to create spokesperson');
      return res.status(500).json({ error: 'Failed to create spokesperson.' });
    }
  });

  router.put('/:id', async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid spokesperson ID.' });
    }
    const parsed = spokespersonSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }

    try {
      const updated = await Spokesperson.findByIdAndUpdate(
        id,
        { $set: parsed.data },
        { returnDocument: 'after', runValidators: true },
      ).lean();
      if (!updated) {
        return res.status(404).json({ error: 'Spokesperson not found.' });
      }
      return res.json({ spokesperson: updated });
    } catch (err) {
      if (err?.code === 11000) {
        return res.status(409).json({ error: `A spokesperson with email ${parsed.data.email} already exists.` });
      }
      logger.error({ err: err.message, id }, 'Failed to update spokesperson');
      return res.status(500).json({ error: 'Failed to update spokesperson.' });
    }
  });

  router.delete('/:id', async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid spokesperson ID.' });
    }
    try {
      const deleted = await Spokesperson.findByIdAndDelete(id).lean();
      if (!deleted) {
        return res.status(404).json({ error: 'Spokesperson not found.' });
      }
      await GroupConfig.updateMany(
        { spokespersonId: deleted._id },
        { $set: { spokespersonId: null } },
      );
      return res.json({ ok: true, id: String(deleted._id) });
    } catch (err) {
      logger.error({ err: err.message, id }, 'Failed to delete spokesperson');
      return res.status(500).json({ error: 'Failed to delete spokesperson.' });
    }
  });

  return router;
}
