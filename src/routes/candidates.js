import { Router } from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import { z } from 'zod';
import {
  deleteImage,
  isCloudinaryConfigured,
  uploadImageBuffer,
  uploadRawBuffer,
} from '../config/cloudinary.js';
import { getDbStatus } from '../config/db.js';
import { logger } from '../config/logger.js';
import { isSafeHttpsUrl } from '../bot/flow.js';
import { Candidate } from '../models/Candidate.js';
import { GroupConfig } from '../models/GroupConfig.js';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PDF_BYTES, files: 2 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'image') {
      if (!ALLOWED_IMAGE_MIME_TYPES.has(file.mimetype)) {
        return cb(new Error('Only JPEG, PNG, and WebP images are allowed for Profile Snapshot.'));
      }
      return cb(null, true);
    }
    if (file.fieldname === 'cvPdf') {
      if (file.mimetype !== 'application/pdf') {
        return cb(new Error('Only PDF files are allowed for Full CV upload.'));
      }
      return cb(null, true);
    }
    return cb(new Error(`Unexpected upload field: ${file.fieldname}`));
  },
});

export function isPdfBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 5) return false;
  // "%PDF-" magic bytes
  return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
}

function sanitizePdfFilename(rawName, fallbackId = 'cv') {
  const base = String(rawName || '')
    .split(/[\\/]/)
    .pop()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 120);
  if (base && base.toLowerCase().endsWith('.pdf')) return base;
  return `${String(fallbackId).replace(/[^A-Za-z0-9_-]/g, '') || 'cv'}-CV.pdf`;
}

function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function parseListField(val) {
  if (Array.isArray(val)) {
    return [...new Set(val.map((v) => String(v).trim()).filter(Boolean))];
  }
  if (typeof val !== 'string' || !val.trim()) {
    return [];
  }
  const trimmed = val.trim();
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) {
        return [...new Set(arr.map((v) => String(v).trim()).filter(Boolean))];
      }
    } catch {
      // Fall through to comma split
    }
  }
  return [...new Set(trimmed.split(',').map((v) => v.trim()).filter(Boolean))];
}

function parseOptionalBoolean(val) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    if (['true', '1', 'yes', 'on'].includes(val.toLowerCase())) return true;
    if (['false', '0', 'no', 'off'].includes(val.toLowerCase())) return false;
  }
  return undefined;
}

const candidateCreateSchema = z.object({
  candidateId: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^EMP-[A-Z0-9]{2,12}$/, 'Employee ID must look like EMP-101'),
  name: z.string().trim().min(2).max(120),
  platform: z.string().trim().min(1).max(60).default('ServiceNow'),
  title: z.string().trim().max(120).default(''),
  roleLabel: z.string().trim().max(120).default(''),
  roleTags: z.array(z.string().trim().max(60)).default([]),
  modules: z.array(z.string().trim().max(80)).min(1, 'At least one module is required'),
  itExperience: z.string().trim().max(60).default(''),
  serviceNowExperience: z.string().trim().max(60).default(''),
  experienceYearsMin: z.coerce.number().min(0).max(60),
  availability: z.string().trim().max(60).default(''),
  location: z.string().trim().max(100).default(''),
  workShift: z.string().trim().max(100).default(''),
  salaryRange: z.string().trim().max(100).default(''),
  certifications: z.array(z.string().trim().max(100)).default([]),
  summary: z.string().trim().max(1000).default(''),
  cvImageUrl: z.string().trim().nullable().optional(),
  cvPdfUrl: z.string().trim().nullable().optional(),
  cvPdfFilename: z.string().trim().max(160).nullable().optional(),
  active: z.boolean().default(true),
});

const candidateUpdateSchema = candidateCreateSchema.partial();

function normalizeBody(raw) {
  const obj = { ...raw };
  if ('modules' in obj) obj.modules = parseListField(obj.modules);
  if ('certifications' in obj) obj.certifications = parseListField(obj.certifications);
  if ('roleTags' in obj) obj.roleTags = parseListField(obj.roleTags);
  if ('active' in obj) {
    const parsedBool = parseOptionalBoolean(obj.active);
    if (parsedBool !== undefined) obj.active = parsedBool;
  }
  if ('cvImageUrl' in obj && obj.cvImageUrl === '') {
    obj.cvImageUrl = null;
  }
  if ('cvPdfUrl' in obj && obj.cvPdfUrl === '') {
    obj.cvPdfUrl = null;
    obj.cvPdfPublicId = null;
    obj.cvPdfFilename = null;
  }
  return obj;
}

function handleUpload(req, res, next) {
  upload.fields([
    { name: 'image', maxCount: 1 },
    { name: 'cvPdf', maxCount: 1 },
  ])(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'Uploaded file exceeds the size limit (5 MB image / 10 MB PDF).' });
    }
    return res.status(400).json({ error: err.message || 'Invalid file upload.' });
  });
}

function ensureDb(req, res, next) {
  if (!getDbStatus().connected) {
    return res.status(503).json({ error: 'MongoDB is not connected. Set MONGODB_URI in .env.' });
  }
  return next();
}

export function createCandidatesRouter() {
  const router = Router();

  router.use(ensureDb);

  router.get('/', async (req, res) => {
    const candidates = await Candidate.find().sort({ candidateId: 1 }).lean();
    res.json({
      candidates,
      cloudinaryConfigured: isCloudinaryConfigured(),
    });
  });

  router.post('/', handleUpload, async (req, res) => {
    const normalized = normalizeBody(req.body || {});
    const parsed = candidateCreateSchema.safeParse(normalized);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }

    const data = parsed.data;
    if (data.cvImageUrl && !isSafeHttpsUrl(data.cvImageUrl)) {
      return res.status(400).json({ error: 'cvImageUrl must be a public https:// URL.' });
    }
    if (data.cvPdfUrl && !isSafeHttpsUrl(data.cvPdfUrl)) {
      return res.status(400).json({ error: 'cvPdfUrl must be a public https:// URL.' });
    }

    const imageFile = req.files?.image?.[0] || null;
    const pdfFile = req.files?.cvPdf?.[0] || null;

    let uploaded = null;
    if (imageFile) {
      if (imageFile.size > MAX_IMAGE_BYTES) {
        return res.status(400).json({ error: 'Profile image must be 5 MB or smaller (WhatsApp limit).' });
      }
      const detectedMime = detectImageType(imageFile.buffer);
      if (!detectedMime) {
        return res.status(400).json({ error: 'Uploaded file is not a valid JPEG, PNG, or WebP image.' });
      }
      if (!isCloudinaryConfigured()) {
        return res.status(503).json({ error: 'CLOUDINARY_URL is not configured on the server.' });
      }
      try {
        uploaded = await uploadImageBuffer(imageFile.buffer, {
          publicId: data.candidateId.toLowerCase(),
        });
        data.cvImageUrl = uploaded.secureUrl;
        data.cvImagePublicId = uploaded.publicId;
        data.cvMediaType = detectedMime;
      } catch (err) {
        logger.error({ err: err.message }, 'Cloudinary upload failed');
        return res.status(502).json({ error: 'Image upload to Cloudinary failed.' });
      }
    }

    let uploadedPdf = null;
    if (pdfFile) {
      if (!isPdfBuffer(pdfFile.buffer)) {
        if (uploaded?.publicId) await deleteImage(uploaded.publicId);
        return res.status(400).json({ error: 'Uploaded CV file is not a valid PDF.' });
      }
      if (!isCloudinaryConfigured()) {
        if (uploaded?.publicId) await deleteImage(uploaded.publicId);
        return res.status(503).json({ error: 'CLOUDINARY_URL is not configured on the server.' });
      }
      try {
        uploadedPdf = await uploadRawBuffer(pdfFile.buffer, {
          publicId: `${data.candidateId.toLowerCase()}-cv.pdf`,
        });
        data.cvPdfUrl = uploadedPdf.secureUrl;
        data.cvPdfPublicId = uploadedPdf.publicId;
        data.cvPdfFilename = sanitizePdfFilename(pdfFile.originalname, data.candidateId);
      } catch (err) {
        if (uploaded?.publicId) await deleteImage(uploaded.publicId);
        logger.error({ err: err.message }, 'Cloudinary PDF upload failed');
        return res.status(502).json({ error: 'PDF CV upload to Cloudinary failed.' });
      }
    }

    if (!data.serviceNowExperience) {
      data.serviceNowExperience = `${data.experienceYearsMin}+ Years`;
    }

    try {
      const created = await Candidate.create(data);
      return res.status(201).json({ candidate: created });
    } catch (err) {
      // Avoid leaving orphaned Cloudinary assets when DB creation fails (e.g. duplicate candidateId).
      if (uploaded?.publicId) {
        await deleteImage(uploaded.publicId);
      }
      if (uploadedPdf?.publicId) {
        await deleteImage(uploadedPdf.publicId, { resourceType: 'raw' });
      }
      if (err?.code === 11000) {
        return res.status(409).json({ error: `Candidate ID ${data.candidateId} already exists.` });
      }
      logger.error({ err: err.message }, 'Failed to create candidate');
      return res.status(500).json({ error: 'Failed to create candidate.' });
    }
  });

  router.put('/:id', handleUpload, async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid candidate record ID.' });
    }

    const existing = await Candidate.findById(id);
    if (!existing) {
      return res.status(404).json({ error: 'Candidate not found.' });
    }

    const normalized = normalizeBody(req.body || {});
    const parsed = candidateUpdateSchema.safeParse(normalized);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }

    const data = parsed.data;
    if (data.cvImageUrl && !isSafeHttpsUrl(data.cvImageUrl)) {
      return res.status(400).json({ error: 'cvImageUrl must be a public https:// URL.' });
    }
    if (data.cvPdfUrl && !isSafeHttpsUrl(data.cvPdfUrl)) {
      return res.status(400).json({ error: 'cvPdfUrl must be a public https:// URL.' });
    }

    const imageFile = req.files?.image?.[0] || null;
    const pdfFile = req.files?.cvPdf?.[0] || null;
    let uploaded = null;
    let uploadedPdf = null;
    const oldPublicId = existing.cvImagePublicId;
    const oldPdfPublicId = existing.cvPdfPublicId;
    const oldImageUrl = existing.cvImageUrl;
    const oldPdfUrl = existing.cvPdfUrl;

    if (imageFile) {
      if (imageFile.size > MAX_IMAGE_BYTES) {
        return res.status(400).json({ error: 'Profile image must be 5 MB or smaller (WhatsApp limit).' });
      }
      const detectedMime = detectImageType(imageFile.buffer);
      if (!detectedMime) {
        return res.status(400).json({ error: 'Uploaded file is not a valid JPEG, PNG, or WebP image.' });
      }
      if (!isCloudinaryConfigured()) {
        return res.status(503).json({ error: 'CLOUDINARY_URL is not configured on the server.' });
      }
      try {
        const publicId = (data.candidateId || existing.candidateId).toLowerCase();
        uploaded = await uploadImageBuffer(imageFile.buffer, { publicId });
        data.cvImageUrl = uploaded.secureUrl;
        data.cvImagePublicId = uploaded.publicId;
        data.cvMediaType = detectedMime;
      } catch (err) {
        logger.error({ err: err.message }, 'Cloudinary upload failed on update');
        return res.status(502).json({ error: 'Image upload to Cloudinary failed.' });
      }
    } else if ('cvImageUrl' in data && data.cvImageUrl !== existing.cvImageUrl) {
      data.cvImagePublicId = null;
    }

    if (pdfFile) {
      if (!isPdfBuffer(pdfFile.buffer)) {
        if (uploaded?.publicId && uploaded.publicId !== oldPublicId) {
          await deleteImage(uploaded.publicId);
        }
        return res.status(400).json({ error: 'Uploaded CV file is not a valid PDF.' });
      }
      if (!isCloudinaryConfigured()) {
        if (uploaded?.publicId && uploaded.publicId !== oldPublicId) {
          await deleteImage(uploaded.publicId);
        }
        return res.status(503).json({ error: 'CLOUDINARY_URL is not configured on the server.' });
      }
      try {
        const pdfId = `${(data.candidateId || existing.candidateId).toLowerCase()}-cv.pdf`;
        uploadedPdf = await uploadRawBuffer(pdfFile.buffer, { publicId: pdfId });
        data.cvPdfUrl = uploadedPdf.secureUrl;
        data.cvPdfPublicId = uploadedPdf.publicId;
        data.cvPdfFilename = sanitizePdfFilename(
          pdfFile.originalname,
          data.candidateId || existing.candidateId,
        );
      } catch (err) {
        if (uploaded?.publicId && uploaded.publicId !== oldPublicId) {
          await deleteImage(uploaded.publicId);
        }
        logger.error({ err: err.message }, 'Cloudinary PDF upload failed on update');
        return res.status(502).json({ error: 'PDF CV upload to Cloudinary failed.' });
      }
    } else if ('cvPdfUrl' in data && data.cvPdfUrl !== existing.cvPdfUrl) {
      data.cvPdfPublicId = null;
      if (!data.cvPdfFilename) {
        data.cvPdfFilename = null;
      }
    }

    Object.assign(existing, data);
    try {
      await existing.save();
    } catch (err) {
      if (uploaded?.publicId && uploaded.publicId !== oldPublicId) {
        await deleteImage(uploaded.publicId);
      }
      if (uploadedPdf?.publicId && uploadedPdf.publicId !== oldPdfPublicId) {
        await deleteImage(uploadedPdf.publicId, { resourceType: 'raw' });
      }
      if (err?.code === 11000) {
        return res.status(409).json({ error: 'Candidate ID already exists.' });
      }
      logger.error({ err: err.message }, 'Failed to update candidate');
      return res.status(500).json({ error: 'Failed to update candidate.' });
    }

    // Delete previous Cloudinary assets if replaced by a different asset, replaced by an external URL, or cleared.
    const replacedImage =
      oldPublicId &&
      ((uploaded?.publicId && oldPublicId !== uploaded.publicId) ||
        (!uploaded && 'cvImageUrl' in data && data.cvImageUrl !== oldImageUrl));
    const replacedPdf =
      oldPdfPublicId &&
      ((uploadedPdf?.publicId && oldPdfPublicId !== uploadedPdf.publicId) ||
        (!uploadedPdf && 'cvPdfUrl' in data && data.cvPdfUrl !== oldPdfUrl));
    if (replacedImage) {
      await deleteImage(oldPublicId);
    }
    if (replacedPdf) {
      await deleteImage(oldPdfPublicId, { resourceType: 'raw' });
    }

    return res.json({ candidate: existing });
  });

  router.delete('/:id', async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid candidate record ID.' });
    }

    const deleted = await Candidate.findByIdAndDelete(id);
    if (!deleted) {
      return res.status(404).json({ error: 'Candidate not found.' });
    }

    if (deleted.cvImagePublicId) {
      await deleteImage(deleted.cvImagePublicId);
    }
    if (deleted.cvPdfPublicId) {
      await deleteImage(deleted.cvPdfPublicId, { resourceType: 'raw' });
    }

    await GroupConfig.updateMany(
      { assignedCandidateIds: deleted.candidateId },
      { $pull: { assignedCandidateIds: deleted.candidateId } },
    );

    return res.json({ ok: true, candidateId: deleted.candidateId });
  });

  return router;
}
