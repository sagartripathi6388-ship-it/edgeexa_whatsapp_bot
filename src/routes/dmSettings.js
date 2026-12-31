import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import {
  getIstDateKey,
  MAX_STATUS_CHECKS_PER_WINDOW,
  responseForDmApprovalStatus,
  STATUS_CHECK_WINDOW_MS,
} from '../bot/dmGate.js';
import { getDbStatus } from '../config/db.js';
import { logger } from '../config/logger.js';
import { formatPhoneDisplay, normalizePhoneDigits } from '../config/phone.js';
import {
  dmSettingsSchema,
  getDmSettings,
  saveDmSettings,
} from '../config/settings.js';
import { DM_ACCESS_STATUSES, DmAccess } from '../models/DmAccess.js';
import { Spokesperson } from '../models/Spokesperson.js';
import { isMailerConfigured, isValidEmail, sanitizeEmailList } from '../services/mailer.js';

const dmAccessCreateSchema = z.object({
  phone: z.string().trim().min(7, 'WhatsApp number is required').max(40),
  name: z.string().trim().max(120).default(''),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(160)
    .default('')
    .refine((v) => v === '' || isValidEmail(v), { message: 'Valid email is required' }),
  status: z.enum(DM_ACCESS_STATUSES).default('APPROVED'),
  showAllCandidates: z.boolean().default(true),
  assignedCandidateIds: z.array(z.string().trim().toUpperCase().max(30)).default([]),
  spokespersonId: z.string().trim().nullable().optional(),
  ccEmails: z.array(z.string().trim().max(160)).default([]),
});

const dmAccessPatchSchema = z.object({
  name: z.string().trim().max(120).optional(),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(160)
    .refine((v) => v === '' || isValidEmail(v), { message: 'Valid email is required' })
    .optional(),
  status: z.enum(DM_ACCESS_STATUSES).optional(),
  showAllCandidates: z.boolean().optional(),
  assignedCandidateIds: z.array(z.string().trim().toUpperCase().max(30)).optional(),
  spokespersonId: z.string().trim().nullable().optional(),
  ccEmails: z.array(z.string().trim().max(160)).optional(),
});

async function resolveOptionalSpokespersonId(rawId) {
  if (!rawId) return null;
  if (!mongoose.isValidObjectId(rawId)) {
    throw Object.assign(new Error('Invalid spokesperson selection.'), { statusCode: 400 });
  }
  const sp = await Spokesperson.findById(rawId).select('_id').lean();
  if (!sp) {
    throw Object.assign(new Error('Selected spokesperson no longer exists.'), { statusCode: 400 });
  }
  return sp._id;
}

export function createDmSettingsRouter(botManager) {
  const router = Router();

  const notifyDmApproved = async (entry) => {
    if (!entry?.phoneDigits) {
      return { sent: false, reason: 'Missing WhatsApp phone number.' };
    }
    if (typeof botManager?.sendDirectTextMessage !== 'function') {
      return { sent: false, reason: 'WhatsApp bot manager is unavailable.' };
    }
    const reply = responseForDmApprovalStatus({ status: 'APPROVED' });
    try {
      return await botManager.sendDirectTextMessage(entry.phoneDigits, reply.text);
    } catch (err) {
      logger.warn({ err: err.message, phoneDigits: entry.phoneDigits }, 'DM approval notification failed');
      return { sent: false, reason: err.message || 'Notification failed.' };
    }
  };

  router.use((req, res, next) => {
    if (!getDbStatus().connected) {
      return res.status(503).json({ error: 'MongoDB is not connected.' });
    }
    return next();
  });

  router.get('/', async (req, res) => {
    const statusFilter =
      typeof req.query.status === 'string' && DM_ACCESS_STATUSES.includes(req.query.status)
        ? { status: req.query.status }
        : {};
    const [settings, spokespeople, accessList] = await Promise.all([
      getDmSettings(),
      Spokesperson.find().sort({ name: 1 }).lean(),
      DmAccess.find(statusFilter).sort({ updatedAt: -1 }).limit(500).lean(),
    ]);
    const spMap = new Map(spokespeople.map((sp) => [String(sp._id), sp]));

    res.json({
      settings,
      spokespeople,
      mailerConfigured: isMailerConfigured(),
      todayKey: getIstDateKey(),
      maxStatusChecksPerWindow: MAX_STATUS_CHECKS_PER_WINDOW,
      statusCheckWindowMs: STATUS_CHECK_WINDOW_MS,
      accessList: accessList.map((doc) => {
        const spId = doc.spokespersonId ? String(doc.spokespersonId) : '';
        const sp = spId ? spMap.get(spId) : null;
        return {
          ...doc,
          spokespersonId: sp ? spId : '',
          spokespersonName: sp?.name || '',
        };
      }),
    });
  });

  router.put('/', async (req, res) => {
    const parsed = dmSettingsSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }
    try {
      const dmSpokespersonId = await resolveOptionalSpokespersonId(parsed.data.dmSpokespersonId);
      const saved = await saveDmSettings({
        dmSpokespersonId,
        dmNotifyEmail: parsed.data.dmNotifyEmail,
      });
      return res.json({ settings: saved });
    } catch (err) {
      if (err?.statusCode === 400) {
        return res.status(400).json({ error: err.message });
      }
      logger.error({ err: err.message }, 'Failed to save DM settings');
      return res.status(500).json({ error: 'Failed to save DM settings.' });
    }
  });

  router.post('/access', async (req, res) => {
    const parsed = dmAccessCreateSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }
    const phoneDigits = normalizePhoneDigits(parsed.data.phone);
    if (!phoneDigits) {
      return res.status(400).json({ error: 'Enter a valid 10–15 digit WhatsApp number.' });
    }
    const invalidCc = parsed.data.ccEmails.filter((e) => e && !isValidEmail(e));
    if (invalidCc.length > 0) {
      return res.status(400).json({ error: `Invalid CC email address(es): ${invalidCc.join(', ')}` });
    }
    try {
      const spokespersonId = await resolveOptionalSpokespersonId(parsed.data.spokespersonId);
      const cleanAssigned = [
        ...new Set(parsed.data.assignedCandidateIds.map((id) => id.trim().toUpperCase()).filter(Boolean)),
      ];
      const existing = await DmAccess.findOne({ phoneDigits }).select('status').lean();
      const saved = await DmAccess.findOneAndUpdate(
        { phoneDigits },
        {
          $set: {
            phoneDigits,
            phone: formatPhoneDisplay(phoneDigits),
            name: parsed.data.name,
            email: parsed.data.email,
            status: parsed.data.status,
            approvalSource: 'MANUAL',
            sourceGroupNames: [],
            sourceGroupJids: [],
            statusCheckCount: 0,
            statusCheckDate: '',
            statusCheckTimestamps: [],
            showAllCandidates: parsed.data.showAllCandidates,
            assignedCandidateIds: cleanAssigned,
            spokespersonId,
            ccEmails: sanitizeEmailList(parsed.data.ccEmails),
          },
        },
        { upsert: true, returnDocument: 'after', runValidators: true },
      ).lean();
      const notification =
        saved.status === 'APPROVED' && existing?.status !== 'APPROVED'
          ? await notifyDmApproved(saved)
          : null;
      return res.status(201).json({ entry: saved, notification });
      
    } catch (err) {
      if (err?.statusCode === 400) {
        return res.status(400).json({ error: err.message });
      }
      logger.error({ err: err.message }, 'Failed to save DM access entry');
      return res.status(500).json({ error: 'Failed to save DM access entry.' });
    }
  });

  router.patch('/access/:id', async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid DM access ID.' });
    }
    const parsed = dmAccessPatchSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }
    const updates = {};
    if (parsed.data.name !== undefined) updates.name = parsed.data.name;
    if (parsed.data.email !== undefined) updates.email = parsed.data.email;
    if (parsed.data.status !== undefined) updates.status = parsed.data.status;
    if (parsed.data.showAllCandidates !== undefined) {
      updates.showAllCandidates = parsed.data.showAllCandidates;
    }
    if (parsed.data.assignedCandidateIds !== undefined) {
      updates.assignedCandidateIds = [
        ...new Set(parsed.data.assignedCandidateIds.map((c) => c.trim().toUpperCase()).filter(Boolean)),
      ];
    }
    if (parsed.data.ccEmails !== undefined) {
      const invalidCc = parsed.data.ccEmails.filter((e) => e && !isValidEmail(e));
      if (invalidCc.length > 0) {
        return res.status(400).json({ error: `Invalid CC email address(es): ${invalidCc.join(', ')}` });
      }
      updates.ccEmails = sanitizeEmailList(parsed.data.ccEmails);
    }
    try {
      if (parsed.data.spokespersonId !== undefined) {
        updates.spokespersonId = await resolveOptionalSpokespersonId(parsed.data.spokespersonId);
      }
      const touchesAccessPolicy =
        parsed.data.status !== undefined ||
        parsed.data.showAllCandidates !== undefined ||
        parsed.data.assignedCandidateIds !== undefined ||
        parsed.data.spokespersonId !== undefined ||
        parsed.data.ccEmails !== undefined;
      if (touchesAccessPolicy) {
        updates.approvalSource = 'MANUAL';
        updates.sourceGroupNames = [];
        updates.sourceGroupJids = [];
      }

      let previousStatus = '';
      if (parsed.data.status !== undefined) {
        const existing = await DmAccess.findById(id).select('status').lean();
        if (!existing) {
          return res.status(404).json({ error: 'DM access entry not found.' });
        }
        previousStatus = existing.status;
        if (existing.status !== parsed.data.status) {
          updates.statusCheckCount = 0;
          updates.statusCheckDate = '';
          updates.statusCheckTimestamps = [];
        }
      }
      const updated = await DmAccess.findByIdAndUpdate(
        id,
        { $set: updates },
        { returnDocument: 'after', runValidators: true },
      ).lean();

      if (!updated) {
        return res.status(404).json({ error: 'DM access entry not found.' });
      }
      // Never notify users when blocked/rejected; only notify on transition to APPROVED.
      const notification =
        parsed.data.status === 'APPROVED' && previousStatus !== 'APPROVED'
          ? await notifyDmApproved(updated)
          : null;
      return res.json({ entry: updated, notification });
    } catch (err) {
      if (err?.statusCode === 400) {
        return res.status(400).json({ error: err.message });
      }
      logger.error({ err: err.message }, 'Failed to update DM access entry');
      return res.status(500).json({ error: 'Failed to update DM access entry.' });
    }
  });

  router.delete('/access/:id', async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid DM access ID.' });
    }
    const deleted = await DmAccess.findByIdAndDelete(id).lean();
    if (!deleted) {
      return res.status(404).json({ error: 'DM access entry not found.' });
    }
    return res.json({ ok: true });
  });

  return router;
}
