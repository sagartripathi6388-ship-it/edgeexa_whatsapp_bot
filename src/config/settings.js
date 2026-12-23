import { z } from 'zod';
import { getDbStatus } from './db.js';
import { logger } from './logger.js';
import { Settings } from '../models/Settings.js';

export const repContactSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
  role: z.string().trim().max(120).default(''),
  phone: z.string().trim().min(3, 'Phone is required').max(40),
  email: z
    .string()
    .trim()
    .max(160)
    .default('')
    .refine((val) => val === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val), {
      message: 'Email must be a valid email address',
    }),
  hours: z.string().trim().max(160).default(''),
});

export function mergeRepresentativeContact(savedRep, fallbackRep) {
  const base = fallbackRep || {};
  if (!savedRep || typeof savedRep !== 'object') {
    return {
      name: base.name || '',
      role: base.role || '',
      phone: base.phone || '',
      email: base.email || '',
      hours: base.hours || '',
    };
  }
  return {
    name: savedRep.name || base.name || '',
    role: savedRep.role ?? base.role ?? '',
    phone: savedRep.phone || base.phone || '',
    email: savedRep.email ?? base.email ?? '',
    hours: savedRep.hours ?? base.hours ?? '',
  };
}

export async function getRepresentativeContact(fallbackRep) {
  if (!getDbStatus().connected) {
    return mergeRepresentativeContact(null, fallbackRep);
  }
  try {
    const doc = await Settings.findOne({ key: 'default' }).select('rep').lean();
    return mergeRepresentativeContact(doc?.rep, fallbackRep);
  } catch (err) {
    logger.warn({ err: err.message }, 'Failed to read representative contact from DB; using env fallback');
    return mergeRepresentativeContact(null, fallbackRep);
  }
}

export async function saveRepresentativeContact(repInput) {
  const updated = await Settings.findOneAndUpdate(
    { key: 'default' },
    { $set: { rep: repInput } },
    { upsert: true, returnDocument: 'after', runValidators: true },
  )
    .select('rep')
    .lean();

  return updated.rep;
}

export const groupMenuSchema = z.object({
  groupMenuMessage: z.string().trim().max(1500).default(''),
});

export async function getGroupMenuMessage() {
  if (!getDbStatus().connected) {
    return '';
  }
  try {
    const doc = await Settings.findOne({ key: 'default' }).select('groupMenuMessage').lean();
    return typeof doc?.groupMenuMessage === 'string' ? doc.groupMenuMessage : '';
  } catch (err) {
    logger.warn({ err: err.message }, 'Failed to read groupMenuMessage from DB; using default');
    return '';
  }
}

export async function saveGroupMenuMessage(message) {
  const updated = await Settings.findOneAndUpdate(
    { key: 'default' },
    { $set: { groupMenuMessage: message } },
    { upsert: true, returnDocument: 'after', runValidators: true },
  )
    .select('groupMenuMessage')
    .lean();

  return updated.groupMenuMessage || '';
}
