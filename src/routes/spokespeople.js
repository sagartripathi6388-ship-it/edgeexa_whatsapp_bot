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
  groupJids: z
    .array(z.string().trim().min(1).max(120))
    .optional(),
});

async function validateGroupAttachment({ groupJids, botManager }) {
  if (!Array.isArray(groupJids)) {
    return null;
  }
  const waStatus = botManager?.getStatus?.();
  const ownerPhone = waStatus?.connectedUser?.phone || '';
  if (waStatus?.status !== 'connected' || !ownerPhone) {
    throw Object.assign(new Error('WhatsApp must be connected to attach groups.'), { status: 409 });
  }

  const cleanJids = [...new Set(groupJids.map((j) => j.trim()).filter(Boolean))];
  const invalid = cleanJids.filter((j) => !j.endsWith('@g.us'));
  if (invalid.length > 0) {
    throw Object.assign(new Error('One or more selected group JIDs are invalid.'), { status: 400 });
  }
  return { ownerPhone, cleanJids };
}

async function syncSpokespersonGroups({ spokespersonId, validated, botManager }) {
  if (!validated) {
    return;
  }
  const { ownerPhone, cleanJids } = validated;

  // Look up live names so newly-linked GroupConfig docs keep human-readable names.
  let liveNameMap = new Map();
  try {
    const liveGroups = await botManager.fetchParticipatingGroups({ force: false });
    liveNameMap = new Map(liveGroups.map((g) => [g.jid, g.name]));
  } catch (err) {
    logger.debug({ err: err.message }, 'Could not read live group names during spokesperson sync');
  }

  // Never attach a spokesperson to the internal HR / CV Intake group.
  const intakeDocs = await GroupConfig.find({ ownerPhone, mode: 'intake' }).select('jid').lean();
  const intakeJids = new Set(intakeDocs.map((d) => d.jid));
  const safeJids = cleanJids.filter((jid) => !intakeJids.has(jid));

  await GroupConfig.updateMany(
    {
      ownerPhone,
      spokespersonId,
      ...(safeJids.length > 0 ? { jid: { $nin: safeJids } } : {}),
    },
    { $set: { spokespersonId: null } },
  );

  for (const jid of safeJids) {
    const liveName = liveNameMap.get(jid);
    await GroupConfig.findOneAndUpdate(
      { ownerPhone, jid },
      {
        $set: {
          ownerPhone,
          jid,
          spokespersonId,
          ...(liveName ? { name: liveName } : {}),
        },
      },
      { upsert: true },
    );
  }
}

export function createSpokespeopleRouter(botManager) {
  const router = Router();

  router.use((req, res, next) => {
    if (!getDbStatus().connected) {
      return res.status(503).json({ error: 'MongoDB is not connected.' });
    }
    return next();
  });

  router.get('/', async (req, res) => {
    const waStatus = botManager?.getStatus?.();
    const ownerPhone = waStatus?.status === 'connected' ? waStatus?.connectedUser?.phone || '' : '';

    // Never expose group names belonging to another WhatsApp account while offline.
    const [spokespeople, attachedGroups] = await Promise.all([
      Spokesperson.find().sort({ name: 1 }).lean(),
      ownerPhone
        ? GroupConfig.find({ spokespersonId: { $ne: null }, ownerPhone })
            .select('jid name spokespersonId ownerPhone')
            .lean()
        : Promise.resolve([]),
    ]);

    const groupsBySp = new Map();
    for (const g of attachedGroups) {
      const key = String(g.spokespersonId);
      const list = groupsBySp.get(key) || [];
      list.push({
        jid: g.jid,
        name: g.name || 'Unnamed Group',
      });
      groupsBySp.set(key, list);
    }

    return res.json({
      spokespeople: spokespeople.map((sp) => {
        const assignedGroups = (groupsBySp.get(String(sp._id)) || []).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
        return {
          ...sp,
          assignedGroups,
          assignedGroupCount: assignedGroups.length,
        };
      }),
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

    const { groupJids, ...fields } = parsed.data;
    try {
      // Validate group attachments BEFORE creating the spokesperson so failures don't leave partial records.
      const validated = await validateGroupAttachment({ groupJids, botManager });
      const created = await Spokesperson.create(fields);
      if (validated) {
        try {
          await syncSpokespersonGroups({
            spokespersonId: created._id,
            validated,
            botManager,
          });
        } catch (syncErr) {
          logger.warn({ err: syncErr.message }, 'Created spokesperson but group attachment failed');
          return res.status(syncErr.status || 500).json({
            error: syncErr.message || 'Created spokesperson, but failed to attach groups.',
            spokesperson: created,
          });
        }
      }
      return res.status(201).json({ spokesperson: created });
    } catch (err) {
      if (err?.status) {
        return res.status(err.status).json({ error: err.message });
      }
      if (err?.code === 11000) {
        return res.status(409).json({ error: `A spokesperson with email ${fields.email} already exists.` });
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

    const { groupJids, ...fields } = parsed.data;
    try {
      const validated = await validateGroupAttachment({ groupJids, botManager });
      const updated = await Spokesperson.findByIdAndUpdate(
        id,
        { $set: fields },
        { returnDocument: 'after', runValidators: true },
      ).lean();
      if (!updated) {
        return res.status(404).json({ error: 'Spokesperson not found.' });
      }
      if (validated) {
        await syncSpokespersonGroups({
          spokespersonId: updated._id,
          validated,
          botManager,
        });
      }
      return res.json({ spokesperson: updated });
    } catch (err) {
      if (err?.status) {
        return res.status(err.status).json({ error: err.message });
      }
      if (err?.code === 11000) {
        return res.status(409).json({ error: `A spokesperson with email ${fields.email} already exists.` });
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
