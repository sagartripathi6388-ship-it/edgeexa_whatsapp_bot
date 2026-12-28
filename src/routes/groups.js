import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { getDbStatus } from '../config/db.js';
import { logger } from '../config/logger.js';
import {
  getGroupMenuMessage,
  groupMenuSchema,
  saveGroupMenuMessage,
} from '../config/settings.js';
import { GroupConfig } from '../models/GroupConfig.js';
import { Spokesperson } from '../models/Spokesperson.js';
import { isMailerConfigured, isValidEmail, sanitizeEmailList } from '../services/mailer.js';

const groupUpdateSchema = z.object({
  name: z.string().trim().max(200).optional(),
  mode: z.enum(['client', 'intake']).default('client'),
  enabled: z.boolean().default(false),
  replyMode: z.enum(['dm', 'group']).default('dm'),
  showAllCandidates: z.boolean().default(true),
  assignedCandidateIds: z.array(z.string().trim().toUpperCase().max(30)).default([]),
  ccEmails: z.array(z.string().trim().max(160)).default([]),
  spokespersonId: z.string().trim().nullable().optional(),
  intakeAllowedPhones: z.array(z.string().trim().max(30)).default([]),
  intakeAllowFromMe: z.boolean().default(true),
  replaceExistingIntake: z.boolean().optional(),
});

export function createGroupsRouter(botManager) {
  const router = Router();

  router.get('/', async (req, res) => {
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const waStatus = botManager.getStatus();
    const isConnected = waStatus.status === 'connected';
    const ownerPhone = waStatus.connectedUser?.phone || '';
    let liveGroups = [];
    let fetchError = null;

    if (!isConnected || !ownerPhone) {
      return res.json({
        groups: [],
        spokespeople: getDbStatus().connected ? await Spokesperson.find().sort({ name: 1 }).lean() : [],
        groupMenuMessage: await getGroupMenuMessage(),
        whatsappConnected: false,
        ownerPhone: '',
        mailerConfigured: isMailerConfigured(),
        fetchError: null,
      });
    }

    try {
      liveGroups = await botManager.fetchParticipatingGroups({ force: forceRefresh });
    } catch (err) {
      fetchError = err.message;
      logger.warn({ err: err.message }, 'Failed to fetch participating WhatsApp groups');
    }

    const [savedConfigs, spokespeople] = getDbStatus().connected
      ? await Promise.all([
          GroupConfig.find({ ownerPhone }).lean(),
          Spokesperson.find().sort({ name: 1 }).lean(),
        ])
      : [[], []];
    const savedMap = new Map(savedConfigs.map((cfg) => [cfg.jid, cfg]));
    const spMap = new Map(spokespeople.map((sp) => [String(sp._id), sp]));
    const merged = [];

    for (const lg of liveGroups) {
      const saved = savedMap.get(lg.jid);
      const spId = saved?.spokespersonId ? String(saved.spokespersonId) : '';
      const sp = spId ? spMap.get(spId) : null;
      merged.push({
        jid: lg.jid,
        name: lg.name,
        size: lg.size,
        online: true,
        mode: saved?.mode === 'intake' ? 'intake' : 'client',
        enabled: Boolean(saved?.enabled),
        replyMode: saved?.replyMode || 'dm',
        showAllCandidates: saved?.showAllCandidates !== false,
        assignedCandidateIds: saved?.assignedCandidateIds || [],
        ccEmails: saved?.ccEmails || [],
        spokespersonId: sp ? spId : '',
        spokespersonName: sp?.name || '',
        spokespersonEmail: sp?.email || '',
        intakeAllowedPhones: Array.isArray(saved?.intakeAllowedPhones)
          ? saved.intakeAllowedPhones
          : [],
        intakeAllowFromMe: saved?.intakeAllowFromMe !== false,
      });
    }

    const groupMenuMessage = await getGroupMenuMessage();
    res.json({
      groups: merged,
      spokespeople,
      groupMenuMessage,
      whatsappConnected: true,
      ownerPhone,
      mailerConfigured: isMailerConfigured(),
      fetchError,
    });
  });

  // Shared 2-option menu message used across all enabled groups (registered before /:jid).
  router.put('/menu', async (req, res) => {
    if (!getDbStatus().connected) {
      return res.status(503).json({ error: 'MongoDB is not connected.' });
    }
    const parsed = groupMenuSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }
    try {
      const saved = await saveGroupMenuMessage(parsed.data.groupMenuMessage);
      return res.json({ groupMenuMessage: saved });
    } catch (err) {
      logger.error({ err: err.message }, 'Failed to save common group menu message');
      return res.status(500).json({ error: 'Failed to save common group menu message.' });
    }
  });

  router.get('/:jid/members', async (req, res) => {
    const groupJid = decodeURIComponent(req.params.jid || '').trim();
    if (!groupJid.endsWith('@g.us')) {
      return res.status(400).json({ error: 'Invalid WhatsApp group JID.' });
    }
    const waStatus = botManager.getStatus();
    const ownerPhone = waStatus.connectedUser?.phone || '';
    if (waStatus.status !== 'connected' || !ownerPhone) {
      return res.status(409).json({ error: 'WhatsApp must be connected to load group members.' });
    }
    try {
      const members = await botManager.fetchGroupMembers(groupJid);
      const saved = getDbStatus().connected
        ? await GroupConfig.findOne({ ownerPhone, jid: groupJid })
            .select('intakeAllowedPhones intakeAllowFromMe')
            .lean()
        : null;
      const allowedSet = new Set(
        (saved?.intakeAllowedPhones || []).map((p) => String(p).replace(/\D/g, '')).filter(Boolean),
      );
      return res.json({
        members: members.map((m) => ({
          ...m,
          allowed: allowedSet.has(m.phoneDigits),
        })),
        intakeAllowFromMe: saved?.intakeAllowFromMe !== false,
        botPhone: ownerPhone,
      });
    } catch (err) {
      logger.warn({ err: err.message, groupJid }, 'Failed to fetch WhatsApp group members');
      return res.status(502).json({ error: err.message || 'Failed to load group members.' });
    }
  });

  router.put('/:jid', async (req, res) => {
    if (!getDbStatus().connected) {
      return res.status(503).json({ error: 'MongoDB is not connected.' });
    }

    const groupJid = decodeURIComponent(req.params.jid || '').trim();
    if (!groupJid.endsWith('@g.us')) {
      return res.status(400).json({ error: 'Invalid WhatsApp group JID.' });
    }

    const parsed = groupUpdateSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }

    const isIntake = parsed.data.mode === 'intake';
    if (!isIntake) {
      const invalidCc = parsed.data.ccEmails.filter((e) => e && !isValidEmail(e));
      if (invalidCc.length > 0) {
        return res.status(400).json({
          error: `Invalid CC email address(es): ${invalidCc.join(', ')}`,
        });
      }
    }

    const cleanAssigned = isIntake
      ? []
      : [
          ...new Set(
            parsed.data.assignedCandidateIds.map((id) => id.trim().toUpperCase()).filter(Boolean),
          ),
        ];
    const cleanCc = isIntake ? [] : sanitizeEmailList(parsed.data.ccEmails);
    const cleanAllowedPhones = [
      ...new Set(
        parsed.data.intakeAllowedPhones.map((p) => String(p).replace(/\D/g, '')).filter(Boolean),
      ),
    ];

    const waStatus = botManager.getStatus();
    const ownerPhone = waStatus.connectedUser?.phone || '';
    if (waStatus.status !== 'connected' || !ownerPhone) {
      return res.status(409).json({
        error: 'WhatsApp must be connected to save settings for a group.',
      });
    }

    let resolvedSpokespersonId = null;
    if (!isIntake && parsed.data.spokespersonId) {
      if (!mongoose.isValidObjectId(parsed.data.spokespersonId)) {
        return res.status(400).json({ error: 'Invalid spokesperson selection.' });
      }
      const spExists = await Spokesperson.findById(parsed.data.spokespersonId).select('_id').lean();
      if (!spExists) {
        return res.status(400).json({ error: 'Selected spokesperson no longer exists.' });
      }
      resolvedSpokespersonId = spExists._id;
    }

    try {
      // Strictly enforce only one HR / CV Intake group per connected WhatsApp account.
      if (isIntake) {
        const existingIntake = await GroupConfig.findOne({
          ownerPhone,
          mode: 'intake',
          jid: { $ne: groupJid },
        })
          .select('jid name')
          .lean();
        if (existingIntake) {
          if (!parsed.data.replaceExistingIntake) {
            return res.status(409).json({
              error: `Only one HR / CV Intake group is allowed. "${existingIntake.name || existingIntake.jid}" is currently set as the HR / CV Intake group.`,
              existingIntakeGroup: existingIntake,
            });
          }
          await GroupConfig.updateOne(
            { ownerPhone, jid: existingIntake.jid },
            { $set: { mode: 'client', enabled: false } },
          );
        }
      }

      const updated = await GroupConfig.findOneAndUpdate(
        { ownerPhone, jid: groupJid },
        {
          $set: {
            ownerPhone,
            jid: groupJid,
            name: parsed.data.name || '',
            mode: parsed.data.mode,
            enabled: isIntake ? true : parsed.data.enabled,
            replyMode: isIntake ? 'group' : parsed.data.replyMode,
            showAllCandidates: isIntake ? true : parsed.data.showAllCandidates,
            assignedCandidateIds: cleanAssigned,
            ccEmails: cleanCc,
            spokespersonId: isIntake ? null : resolvedSpokespersonId,
            intakeAllowedPhones: cleanAllowedPhones,
            intakeAllowFromMe: parsed.data.intakeAllowFromMe,
          },
        },
        { upsert: true, returnDocument: 'after', runValidators: true },
      ).lean();

      return res.json({ group: updated });
    } catch (err) {
      if (err?.code === 11000) {
        return res.status(409).json({
          error: 'Only one HR / CV Intake group is allowed. Disable the existing intake group first.',
        });
      }
      logger.error({ err: err.message, groupJid }, 'Failed to save group config');
      return res.status(500).json({ error: 'Failed to save group configuration.' });
    }
  });

  return router;
}
