import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { getDbStatus } from '../config/db.js';
import { logger } from '../config/logger.js';
import { formatPhoneDisplay, normalizePhoneDigits } from '../config/phone.js';
import { Client } from '../models/Client.js';
import { isValidEmail } from '../services/mailer.js';

const clientSchema = z.object({
  phone: z.string().trim().min(7, 'WhatsApp number is required').max(40),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(160)
    .refine((v) => isValidEmail(v), { message: 'Valid email is required' }),
  name: z.string().trim().max(120).default(''),
});

function splitCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === ',' && !inQuotes) {
      fields.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  fields.push(current.trim());
  return fields;
}

export function parseClientsCsv(csvText) {
  const lines = String(csvText ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const valid = [];
  const errors = [];
  const dedup = new Map();

  if (lines.length === 0) {
    return { valid, errors: ['CSV is empty.'] };
  }

  let startIdx = 0;
  let phoneCol = 0;
  let emailCol = 1;
  let nameCol = 2;

  const firstCols = splitCsvLine(lines[0]).map((c) => c.toLowerCase());
  const looksLikeHeader =
    firstCols.some((c) => /phone|whatsapp|number|mobile/.test(c)) &&
    firstCols.some((c) => /email|mail/.test(c));

  if (looksLikeHeader) {
    startIdx = 1;
    phoneCol = firstCols.findIndex((c) => /phone|whatsapp|number|mobile/.test(c));
    emailCol = firstCols.findIndex((c) => /email|mail/.test(c));
    nameCol = firstCols.findIndex((c) => /name|client/.test(c));
  }

  for (let i = startIdx; i < lines.length; i += 1) {
    const rowNum = i + 1;
    const cols = splitCsvLine(lines[i]);
    const rawPhone = cols[phoneCol] || '';
    const rawEmail = (cols[emailCol] || '').toLowerCase();
    const rawName = nameCol >= 0 ? cols[nameCol] || '' : '';

    const phoneDigits = normalizePhoneDigits(rawPhone);
    if (!phoneDigits) {
      if (errors.length < 20) errors.push(`Row ${rowNum}: invalid phone "${rawPhone}"`);
      continue;
    }
    if (!isValidEmail(rawEmail)) {
      if (errors.length < 20) errors.push(`Row ${rowNum}: invalid email "${rawEmail}"`);
      continue;
    }

    dedup.set(phoneDigits, {
      phoneDigits,
      phone: formatPhoneDisplay(phoneDigits),
      email: rawEmail,
      name: rawName.slice(0, 120),
    });
  }

  for (const row of dedup.values()) {
    valid.push(row);
  }
  return { valid, errors };
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function createClientsRouter() {
  const router = Router();

  router.use((req, res, next) => {
    if (!getDbStatus().connected) {
      return res.status(503).json({ error: 'MongoDB is not connected.' });
    }
    return next();
  });

  router.get('/', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const filter = {};
    if (q) {
      const re = new RegExp(escapeRegex(q), 'i');
      filter.$or = [{ phone: re }, { phoneDigits: re }, { email: re }, { name: re }];
    }
    const clients = await Client.find(filter).sort({ updatedAt: -1 }).limit(500).lean();
    res.json({ clients });
  });

  router.post('/', async (req, res) => {
    const parsed = clientSchema.safeParse(req.body || {});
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

    try {
      const saved = await Client.findOneAndUpdate(
        { phoneDigits },
        {
          $set: {
            phoneDigits,
            phone: formatPhoneDisplay(phoneDigits),
            email: parsed.data.email,
            name: parsed.data.name,
            source: 'admin',
          },
        },
        { upsert: true, returnDocument: 'after', runValidators: true },
      ).lean();
      return res.status(201).json({ client: saved });
    } catch (err) {
      logger.error({ err: err.message }, 'Failed to save client');
      return res.status(500).json({ error: 'Failed to save client.' });
    }
  });

  router.put('/:id', async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid client ID.' });
    }

    const parsed = clientSchema.safeParse(req.body || {});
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

    try {
      const updated = await Client.findByIdAndUpdate(
        id,
        {
          $set: {
            phoneDigits,
            phone: formatPhoneDisplay(phoneDigits),
            email: parsed.data.email,
            name: parsed.data.name,
            source: 'admin',
          },
        },
        { returnDocument: 'after', runValidators: true },
      ).lean();
      if (!updated) {
        return res.status(404).json({ error: 'Client not found.' });
      }
      return res.json({ client: updated });
    } catch (err) {
      if (err?.code === 11000) {
        return res.status(409).json({ error: 'Another client already uses that WhatsApp number.' });
      }
      logger.error({ err: err.message }, 'Failed to update client');
      return res.status(500).json({ error: 'Failed to update client.' });
    }
  });

  router.delete('/:id', async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid client ID.' });
    }
    const deleted = await Client.findByIdAndDelete(id).lean();
    if (!deleted) {
      return res.status(404).json({ error: 'Client not found.' });
    }
    return res.json({ ok: true });
  });

  router.post('/import', async (req, res) => {
    const csvText = typeof req.body?.csv === 'string' ? req.body.csv : '';
    if (!csvText.trim()) {
      return res.status(400).json({ error: 'CSV content is empty.' });
    }
    if (csvText.length > 500_000) {
      return res.status(400).json({ error: 'CSV file is too large (max 500 KB).' });
    }

    const { valid, errors } = parseClientsCsv(csvText);
    if (valid.length === 0) {
      return res.status(400).json({
        error: 'No valid rows found in CSV.',
        details: errors,
      });
    }

    try {
      const ops = valid.map((row) => ({
        updateOne: {
          filter: { phoneDigits: row.phoneDigits },
          update: {
            $set: {
              phoneDigits: row.phoneDigits,
              phone: row.phone,
              email: row.email,
              source: 'admin',
              ...(row.name ? { name: row.name } : {}),
            },
          },
          upsert: true,
        },
      }));
      const result = await Client.bulkWrite(ops, { ordered: false });
      return res.json({
        imported: result.upsertedCount || 0,
        updated: result.modifiedCount || 0,
        totalValid: valid.length,
        skipped: errors.length,
        errors,
      });
    } catch (err) {
      logger.error({ err: err.message }, 'Client CSV bulk import failed');
      return res.status(500).json({ error: 'Failed to import clients.' });
    }
  });

  return router;
}
