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

export const dmSettingsSchema = z.object({
  dmSpokespersonId: z.string().trim().nullable().optional(),
  dmNotifyEmail: z
    .string()
    .trim()
    .toLowerCase()
    .max(160)
    .default('')
    .refine((val) => val === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val), {
      message: 'Contact email must be a valid email address',
    }),
});

export async function getDmSettings() {
  if (!getDbStatus().connected) {
    return { dmSpokespersonId: '', dmNotifyEmail: '' };
  }
  try {
    const doc = await Settings.findOne({ key: 'default' })
      .select('dmSpokespersonId dmNotifyEmail')
      .lean();
    return {
      dmSpokespersonId: doc?.dmSpokespersonId ? String(doc.dmSpokespersonId) : '',
      dmNotifyEmail: typeof doc?.dmNotifyEmail === 'string' ? doc.dmNotifyEmail : '',
    };
  } catch (err) {
    logger.warn({ err: err.message }, 'Failed to read DM settings from DB; using defaults');
    return { dmSpokespersonId: '', dmNotifyEmail: '' };
  }
}

export async function saveDmSettings({ dmSpokespersonId = null, dmNotifyEmail = '' }) {
  const updated = await Settings.findOneAndUpdate(
    { key: 'default' },
    {
      $set: {
        dmSpokespersonId: dmSpokespersonId || null,
        dmNotifyEmail: String(dmNotifyEmail || '').trim().toLowerCase(),
      },
    },
    { upsert: true, returnDocument: 'after', runValidators: true },
  )
    .select('dmSpokespersonId dmNotifyEmail')
    .lean();

  return {
    dmSpokespersonId: updated?.dmSpokespersonId ? String(updated.dmSpokespersonId) : '',
    dmNotifyEmail: typeof updated?.dmNotifyEmail === 'string' ? updated.dmNotifyEmail : '',
  };
}

export const MASK_NAME_MODES = ['FIRST_INITIAL', 'FIRST_ONLY', 'ID_ONLY'];

export const DEFAULT_MARKET_MASK_POLICY = Object.freeze({
  nameMode: 'FIRST_INITIAL',
  hideContactInfo: true,
  hideLocation: false,
  hideWorkShift: false,
  hideClientLocation: true,
  hideSalaryRange: true,
  hideOriginalFilename: true,
});

export const marketMaskPolicySchema = z.object({
  nameMode: z.enum(MASK_NAME_MODES).default('FIRST_INITIAL'),
  hideContactInfo: z.boolean().default(true),
  hideLocation: z.boolean().default(false),
  hideWorkShift: z.boolean().default(false),
  hideClientLocation: z.boolean().default(true),
  hideSalaryRange: z.boolean().default(true),
  hideOriginalFilename: z.boolean().default(true),
});

export function normalizeMarketMaskPolicy(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const nameMode = MASK_NAME_MODES.includes(src.nameMode)
    ? src.nameMode
    : DEFAULT_MARKET_MASK_POLICY.nameMode;
  return {
    nameMode,
    hideContactInfo:
      typeof src.hideContactInfo === 'boolean'
        ? src.hideContactInfo
        : DEFAULT_MARKET_MASK_POLICY.hideContactInfo,
    hideLocation:
      typeof src.hideLocation === 'boolean'
        ? src.hideLocation
        : DEFAULT_MARKET_MASK_POLICY.hideLocation,
    hideWorkShift:
      typeof src.hideWorkShift === 'boolean'
        ? src.hideWorkShift
        : DEFAULT_MARKET_MASK_POLICY.hideWorkShift,
    hideClientLocation:
      typeof src.hideClientLocation === 'boolean'
        ? src.hideClientLocation
        : DEFAULT_MARKET_MASK_POLICY.hideClientLocation,
    hideSalaryRange:
      typeof src.hideSalaryRange === 'boolean'
        ? src.hideSalaryRange
        : DEFAULT_MARKET_MASK_POLICY.hideSalaryRange,
    hideOriginalFilename:
      typeof src.hideOriginalFilename === 'boolean'
        ? src.hideOriginalFilename
        : DEFAULT_MARKET_MASK_POLICY.hideOriginalFilename,
  };
}

/**
 * Fail-closed read of the global Market CV masking policy.
 * Always falls back to DEFAULT_MARKET_MASK_POLICY (strict PII hiding) on DB error or disconnect.
 */
export async function getMarketMaskPolicy() {
  if (!getDbStatus().connected) {
    return { ...DEFAULT_MARKET_MASK_POLICY };
  }
  try {
    const doc = await Settings.findOne({ key: 'default' })
      .select('marketMaskPolicy')
      .lean();
    return normalizeMarketMaskPolicy(doc?.marketMaskPolicy);
  } catch (err) {
    logger.warn({ err: err.message }, 'Failed to read marketMaskPolicy; using strict fail-closed defaults');
    return { ...DEFAULT_MARKET_MASK_POLICY };
  }
}

export async function saveMarketMaskPolicy(input) {
  const normalized = normalizeMarketMaskPolicy(input);
  const updated = await Settings.findOneAndUpdate(
    { key: 'default' },
    { $set: { marketMaskPolicy: normalized } },
    { upsert: true, returnDocument: 'after', runValidators: true },
  )
    .select('marketMaskPolicy')
    .lean();
  return normalizeMarketMaskPolicy(updated?.marketMaskPolicy);
}
