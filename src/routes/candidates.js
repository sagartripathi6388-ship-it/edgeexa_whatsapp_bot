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
import {
  getMarketMaskPolicy,
  marketMaskPolicySchema,
  saveMarketMaskPolicy,
} from '../config/settings.js';
import { isSafeHttpsUrl } from '../bot/flow.js';
import { Candidate } from '../models/Candidate.js';
import { allocateNextCandidateId, peekNextCandidateId } from '../models/Counter.js';
import { GroupConfig } from '../models/GroupConfig.js';
import { getSafeMaskedFilename, maskCandidateForMarket } from '../services/candidateMasker.js';
import { findDuplicateCandidate, formatDuplicateMessage } from '../services/cvDedupe.js';
import {
  DOCX_MIME_TYPE,
  MAX_CV_BYTES,
  PDF_MIME_TYPE,
  computeFileHash,
  detectCvFileType,
  extractCandidateFromCv,
  isPdfBuffer,
  sanitizeCvFilename,
} from '../services/cvExtractor.js';
import { renderCandidateMaskedPdfBuffer } from '../services/maskedCvPdf.js';
import { renderCandidateSnapshotPng } from '../services/snapshotImage.js';

export { isPdfBuffer };

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_CV_MIME_TYPES = new Set([
  PDF_MIME_TYPE,
  DOCX_MIME_TYPE,
  'application/octet-stream', // some browsers send generic MIME for .docx; magic bytes decide
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_CV_BYTES, files: 3 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'image') {
      if (!ALLOWED_IMAGE_MIME_TYPES.has(file.mimetype)) {
        return cb(new Error('Only JPEG, PNG, and WebP images are allowed for Profile Snapshot.'));
      }
      return cb(null, true);
    }
    if (file.fieldname === 'cvPdf' || file.fieldname === 'maskedCvPdf' || file.fieldname === 'cv') {
      const lower = String(file.originalname || '').toLowerCase();
      if (
        !ALLOWED_CV_MIME_TYPES.has(file.mimetype) &&
        !lower.endsWith('.pdf') &&
        !lower.endsWith('.docx')
      ) {
        return cb(new Error('Only PDF and DOCX files are allowed for CV upload.'));
      }
      return cb(null, true);
    }
    return cb(new Error(`Unexpected upload field: ${file.fieldname}`));
  },
});

function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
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

function parseJsonField(val) {
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val === 'object') return val;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function parseOptionalBoolean(val) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    if (['true', '1', 'yes', 'on'].includes(val.toLowerCase())) return true;
    if (['false', '0', 'no', 'off'].includes(val.toLowerCase())) return false;
  }
  return undefined;
}

const keyProjectSchema = z.object({
  clientLocation: z.string().trim().max(100).default(''),
  industry: z.string().trim().max(100).default(''),
  products: z.array(z.string().trim().max(80)).max(10).default([]),
  implementations: z.string().trim().max(700).default(''),
  domainExpertise: z.string().trim().max(400).default(''),
});

const businessOutcomeSchema = z.object({
  module: z.string().trim().max(80),
  description: z.string().trim().max(500),
});

const candidateBaseSchema = z.object({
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
  contactPhone: z.string().trim().max(40).default(''),
  contactEmail: z
    .string()
    .trim()
    .toLowerCase()
    .max(160)
    .default('')
    .refine((v) => v === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), {
      message: 'Contact email must be a valid email address',
    }),
  linkedinUrl: z.string().trim().max(240).default(''),
  certifications: z.array(z.string().trim().max(100)).default([]),
  keyProject: keyProjectSchema.optional(),
  businessOutcomes: z.array(businessOutcomeSchema).max(4).optional(),
  summary: z.string().trim().max(1000).default(''),
  cvImageUrl: z.string().trim().nullable().optional(),
  cvPdfUrl: z.string().trim().nullable().optional(),
  cvPdfFilename: z.string().trim().max(160).nullable().optional(),
  cvMimeType: z.string().trim().max(120).nullable().optional(),
  maskedCvPdfUrl: z.string().trim().nullable().optional(),
  maskedCvPdfFilename: z.string().trim().max(160).nullable().optional(),
  maskedCvMimeType: z.string().trim().max(120).nullable().optional(),
  cvFileHash: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i)
    .nullable()
    .optional(),
  reviewStatus: z.enum(['APPROVED', 'PENDING_REVIEW']).optional(),
  active: z.boolean().default(true),
});

const candidateIdField = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^EMP-[A-Z0-9]{2,12}$/, 'Employee ID must look like EMP-101');

const candidateCreateSchema = candidateBaseSchema.extend({
  candidateId: z.union([candidateIdField, z.literal('AUTO'), z.literal('')]).default('AUTO'),
});

const candidateUpdateSchema = candidateBaseSchema
  .extend({
    candidateId: candidateIdField,
  })
  .partial();

const snapshotPreviewSchema = z.object({
  candidateId: z.string().trim().max(20).default('PREVIEW'),
  name: z.string().trim().max(120).default('Candidate Profile'),
  platform: z.string().trim().max(60).default('ServiceNow'),
  title: z.string().trim().max(120).default(''),
  roleLabel: z.string().trim().max(120).default(''),
  modules: z.array(z.string().trim().max(80)).max(15).default([]),
  itExperience: z.string().trim().max(60).default(''),
  serviceNowExperience: z.string().trim().max(60).default(''),
  experienceYearsMin: z.coerce.number().min(0).max(60).default(0),
  availability: z.string().trim().max(60).default(''),
  location: z.string().trim().max(100).default(''),
  workShift: z.string().trim().max(100).default(''),
  certifications: z.array(z.string().trim().max(100)).max(20).default([]),
  keyProject: keyProjectSchema.optional(),
  businessOutcomes: z.array(businessOutcomeSchema).max(4).optional(),
  summary: z.string().trim().max(1000).default(''),
  salaryRange: z.string().trim().max(100).default(''),
  view: z.enum(['internal', 'market']).default('internal'),
});

function normalizeBody(raw) {
  const obj = { ...raw };
  if ('modules' in obj) obj.modules = parseListField(obj.modules);
  if ('certifications' in obj) obj.certifications = parseListField(obj.certifications);
  if ('roleTags' in obj) obj.roleTags = parseListField(obj.roleTags);
  if ('keyProject' in obj) {
    const parsedKp = parseJsonField(obj.keyProject);
    if (parsedKp !== undefined) {
      obj.keyProject = parsedKp;
    } else {
      delete obj.keyProject;
    }
  }
  if ('businessOutcomes' in obj) {
    const parsedOutcomes = parseJsonField(obj.businessOutcomes);
    if (Array.isArray(parsedOutcomes)) {
      obj.businessOutcomes = parsedOutcomes.filter((b) => b && b.module && b.description);
    } else {
      delete obj.businessOutcomes;
    }
  }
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
    obj.cvMimeType = null;
  }
  if ('cvFileHash' in obj && obj.cvFileHash === '') {
    obj.cvFileHash = null;
  }
  if ('cvMimeType' in obj && obj.cvMimeType === '') {
    obj.cvMimeType = null;
  }
  if ('maskedCvPdfUrl' in obj && obj.maskedCvPdfUrl === '') {
    obj.maskedCvPdfUrl = null;
    obj.maskedCvPdfPublicId = null;
    obj.maskedCvPdfFilename = null;
    obj.maskedCvMimeType = null;
  }
  if ('maskedCvMimeType' in obj && obj.maskedCvMimeType === '') {
    obj.maskedCvMimeType = null;
  }
  return obj;
}

function handleUpload(req, res, next) {
  upload.fields([
    { name: 'image', maxCount: 1 },
    { name: 'cvPdf', maxCount: 1 },
    { name: 'maskedCvPdf', maxCount: 1 },
  ])(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'Uploaded file exceeds the size limit (5 MB image / 10 MB CV).' });
    }
    return res.status(400).json({ error: err.message || 'Invalid file upload.' });
  });
}

function handleSingleCvUpload(req, res, next) {
  upload.single('cv')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'CV file exceeds the 10 MB limit.' });
    }
    return res.status(400).json({ error: err.message || 'Invalid CV upload.' });
  });
}

function ensureDb(req, res, next) {
  if (!getDbStatus().connected) {
    return res.status(503).json({ error: 'MongoDB is not connected. Set MONGODB_URI in .env.' });
  }
  return next();
}

export function createCandidatesRouter(config = {}) {
  const router = Router();
  const geminiConfig = config?.gemini || {};

  // Unsaved preview PNG works even if DB is read-only/offline (still auth-gated in server.js).
  router.post('/preview-snapshot', async (req, res) => {
    const normalized = normalizeBody(req.body || {});
    const parsed = snapshotPreviewSchema.safeParse(normalized);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid snapshot preview data',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }
    try {
      const target =
        parsed.data.view === 'market'
          ? maskCandidateForMarket(parsed.data, await getMarketMaskPolicy())
          : parsed.data;
      const pngBuffer = renderCandidateSnapshotPng(target);
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(pngBuffer);
    } catch (err) {
      logger.error({ err: err.message }, 'Failed to render snapshot preview PNG');
      return res.status(500).json({ error: 'Could not render snapshot preview.' });
    }
  });

  router.use(ensureDb);

  router.get('/mask-policy', async (req, res) => {
    const marketMaskPolicy = await getMarketMaskPolicy();
    res.json({ marketMaskPolicy });
  });

  router.put('/mask-policy', async (req, res) => {
    const parsed = marketMaskPolicySchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }
    try {
      const marketMaskPolicy = await saveMarketMaskPolicy(parsed.data);
      return res.json({ marketMaskPolicy });
    } catch (err) {
      logger.error({ err: err.message }, 'Failed to save market masking policy');
      return res.status(500).json({ error: 'Failed to save masking policy.' });
    }
  });

  router.get('/', async (req, res) => {
    const view = req.query.view === 'market' ? 'market' : 'internal';
    const [candidates, marketMaskPolicy] = await Promise.all([
      Candidate.find().sort({ candidateId: 1 }).lean(),
      getMarketMaskPolicy(),
    ]);
    const list =
      view === 'market'
        ? candidates.map((c) => maskCandidateForMarket(c, marketMaskPolicy))
        : candidates;
    res.json({
      view,
      candidates: list,
      marketMaskPolicy,
      cloudinaryConfigured: isCloudinaryConfigured(),
      aiExtractionConfigured: Boolean(geminiConfig.apiKey),
    });
  });

  router.get('/next-id', async (req, res) => {
    const nextCandidateId = await peekNextCandidateId();
    res.json({ nextCandidateId });
  });

  router.post('/parse-cv', handleSingleCvUpload, async (req, res) => {
    const file = req.file;
    if (!file || !file.buffer) {
      return res.status(400).json({ error: 'Please upload a PDF or DOCX CV file in field "cv".' });
    }
    try {
      const parsed = await extractCandidateFromCv({
        buffer: file.buffer,
        filename: file.originalname,
        apiKey: geminiConfig.apiKey || '',
        model: geminiConfig.model || 'gemini-3.5-flash-lite',
      });

      const duplicate = await findDuplicateCandidate({
        cvFileHash: parsed.cvFileHash,
        name: parsed.extracted?.name,
        platform: parsed.extracted?.platform,
        modules: parsed.extracted?.modules,
        experienceYearsMin: parsed.extracted?.experienceYearsMin,
      });
      const suggestedCandidateId = await peekNextCandidateId();

      return res.json({
        extracted: parsed.extracted,
        warnings: parsed.warnings,
        extractionMode: parsed.extractionMode,
        cvFileHash: parsed.cvFileHash,
        kind: parsed.kind,
        mimeType: parsed.mimeType,
        filename: parsed.sanitizedFilename,
        suggestedCandidateId,
        duplicate,
        duplicateMessage: duplicate ? formatDuplicateMessage(duplicate) : '',
      });
    } catch (err) {
      logger.warn({ err: err.message }, 'CV parse request failed');
      return res.status(400).json({ error: err.message || 'Could not parse CV file.' });
    }
  });

  router.get('/:id/snapshot.png', async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid candidate record ID.' });
    }
    const candidate = await Candidate.findById(id).lean();
    if (!candidate) {
      return res.status(404).json({ error: 'Candidate not found.' });
    }
    try {
      const view = req.query.view === 'market' ? 'market' : 'internal';
      const target =
        view === 'market'
          ? maskCandidateForMarket(candidate, await getMarketMaskPolicy())
          : candidate;
      const pngBuffer = renderCandidateSnapshotPng(target);
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(pngBuffer);
    } catch (err) {
      logger.error({ err: err.message, candidateId: candidate.candidateId }, 'Failed to render candidate snapshot PNG');
      return res.status(500).json({ error: 'Failed to render snapshot.' });
    }
  });

  router.get('/:id/masked-cv.pdf', async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid candidate record ID.' });
    }
    const candidate = await Candidate.findById(id).lean();
    if (!candidate) {
      return res.status(404).json({ error: 'Candidate not found.' });
    }
    try {
      const policy = await getMarketMaskPolicy();
      const masked = maskCandidateForMarket(candidate, policy);
      const pdfBuffer = await renderCandidateMaskedPdfBuffer(masked, { policy });
      const filename = getSafeMaskedFilename(candidate, policy, '.pdf');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
      res.setHeader('Cache-Control', 'no-store');
      return res.send(pdfBuffer);
    } catch (err) {
      logger.error({ err: err.message, candidateId: candidate.candidateId }, 'Failed to render masked CV PDF');
      return res.status(500).json({ error: 'Failed to generate masked CV PDF.' });
    }
  });

  router.post('/:id/approve', async (req, res) => {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid candidate record ID.' });
    }
    const updated = await Candidate.findByIdAndUpdate(
      id,
      { $set: { active: true, reviewStatus: 'APPROVED' } },
      { returnDocument: 'after' },
    ).lean();
    if (!updated) {
      return res.status(404).json({ error: 'Candidate not found.' });
    }
    return res.json({ candidate: updated });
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
    if (data.maskedCvPdfUrl && !isSafeHttpsUrl(data.maskedCvPdfUrl)) {
      return res.status(400).json({ error: 'maskedCvPdfUrl must be a public https:// URL.' });
    }
    if (data.linkedinUrl && !isSafeHttpsUrl(data.linkedinUrl)) {
      return res.status(400).json({ error: 'linkedinUrl must be a public https:// URL.' });
    }

    const imageFile = req.files?.image?.[0] || null;
    const cvFile = req.files?.cvPdf?.[0] || null;
    const maskedCvFile = req.files?.maskedCvPdf?.[0] || null;

    // Validate CV magic bytes and check 2-layer duplicates BEFORE uploading anything to Cloudinary.
    let detectedCv = null;
    let detectedMaskedCv = null;
    let computedCvHash = data.cvFileHash || null;
    if (cvFile) {
      detectedCv = detectCvFileType(cvFile.buffer, cvFile.originalname);
      if (!detectedCv || detectedCv.kind === 'unsupported_doc') {
        return res.status(400).json({ error: 'Uploaded CV file must be a valid PDF or DOCX.' });
      }
      computedCvHash = computeFileHash(cvFile.buffer);
      data.cvFileHash = computedCvHash;
    }
    if (maskedCvFile) {
      detectedMaskedCv = detectCvFileType(maskedCvFile.buffer, maskedCvFile.originalname);
      if (!detectedMaskedCv || detectedMaskedCv.kind === 'unsupported_doc') {
        return res.status(400).json({ error: 'Uploaded Masked CV file must be a valid PDF or DOCX.' });
      }
    }

    const duplicate = await findDuplicateCandidate({
      cvFileHash: computedCvHash,
      name: data.name,
      platform: data.platform,
      modules: data.modules,
      experienceYearsMin: data.experienceYearsMin,
    });
    if (duplicate) {
      return res.status(409).json({
        error: formatDuplicateMessage(duplicate),
        duplicate,
      });
    }

    if (!data.candidateId || data.candidateId === 'AUTO') {
      data.candidateId = await allocateNextCandidateId();
    }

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

    let uploadedCv = null;
    if (cvFile && detectedCv) {
      if (!isCloudinaryConfigured()) {
        if (uploaded?.publicId) await deleteImage(uploaded.publicId);
        return res.status(503).json({ error: 'CLOUDINARY_URL is not configured on the server.' });
      }
      try {
        const ext = detectedCv.kind === 'docx' ? 'docx' : 'pdf';
        uploadedCv = await uploadRawBuffer(cvFile.buffer, {
          publicId: `${data.candidateId.toLowerCase()}-cv.${ext}`,
        });
        data.cvPdfUrl = uploadedCv.secureUrl;
        data.cvPdfPublicId = uploadedCv.publicId;
        data.cvPdfFilename = sanitizeCvFilename(cvFile.originalname, data.candidateId, detectedCv.kind);
        data.cvMimeType = detectedCv.mimeType;
        data.cvFileHash = computedCvHash;
      } catch (err) {
        if (uploaded?.publicId) await deleteImage(uploaded.publicId);
        logger.error({ err: err.message }, 'Cloudinary CV upload failed');
        return res.status(502).json({ error: 'CV upload to Cloudinary failed.' });
      }
    }

    let uploadedMaskedCv = null;
    if (maskedCvFile && detectedMaskedCv) {
      if (!isCloudinaryConfigured()) {
        if (uploaded?.publicId) await deleteImage(uploaded.publicId);
        if (uploadedCv?.publicId) await deleteImage(uploadedCv.publicId, { resourceType: 'raw' });
        return res.status(503).json({ error: 'CLOUDINARY_URL is not configured on the server.' });
      }
      try {
        const ext = detectedMaskedCv.kind === 'docx' ? 'docx' : 'pdf';
        uploadedMaskedCv = await uploadRawBuffer(maskedCvFile.buffer, {
          publicId: `${data.candidateId.toLowerCase()}-masked-cv.${ext}`,
        });
        data.maskedCvPdfUrl = uploadedMaskedCv.secureUrl;
        data.maskedCvPdfPublicId = uploadedMaskedCv.publicId;
        data.maskedCvPdfFilename = sanitizeCvFilename(
          maskedCvFile.originalname,
          `${data.candidateId}-masked`,
          detectedMaskedCv.kind,
        );
        data.maskedCvMimeType = detectedMaskedCv.mimeType;
      } catch (err) {
        if (uploaded?.publicId) await deleteImage(uploaded.publicId);
        if (uploadedCv?.publicId) await deleteImage(uploadedCv.publicId, { resourceType: 'raw' });
        logger.error({ err: err.message }, 'Cloudinary Masked CV upload failed');
        return res.status(502).json({ error: 'Masked CV upload to Cloudinary failed.' });
      }
    }

    if (!data.serviceNowExperience) {
      data.serviceNowExperience = `${data.experienceYearsMin}+ Years`;
    }
    if (!data.itExperience) {
      data.itExperience = data.serviceNowExperience;
    }
    if (!data.reviewStatus) {
      data.reviewStatus = data.active === false ? 'PENDING_REVIEW' : 'APPROVED';
    }

    try {
      const created = await Candidate.create(data);
      return res.status(201).json({ candidate: created });
    } catch (err) {
      if (uploaded?.publicId) {
        await deleteImage(uploaded.publicId);
      }
      if (uploadedCv?.publicId) {
        await deleteImage(uploadedCv.publicId, { resourceType: 'raw' });
      }
      if (uploadedMaskedCv?.publicId) {
        await deleteImage(uploadedMaskedCv.publicId, { resourceType: 'raw' });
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
    if (data.maskedCvPdfUrl && !isSafeHttpsUrl(data.maskedCvPdfUrl)) {
      return res.status(400).json({ error: 'maskedCvPdfUrl must be a public https:// URL.' });
    }
    if (data.linkedinUrl && !isSafeHttpsUrl(data.linkedinUrl)) {
      return res.status(400).json({ error: 'linkedinUrl must be a public https:// URL.' });
    }

    const imageFile = req.files?.image?.[0] || null;
    const cvFile = req.files?.cvPdf?.[0] || null;
    const maskedCvFile = req.files?.maskedCvPdf?.[0] || null;
    let uploaded = null;
    let uploadedCv = null;
    let uploadedMaskedCv = null;
    const oldPublicId = existing.cvImagePublicId;
    const oldPdfPublicId = existing.cvPdfPublicId;
    const oldMaskedPdfPublicId = existing.maskedCvPdfPublicId;
    const oldImageUrl = existing.cvImageUrl;
    const oldPdfUrl = existing.cvPdfUrl;
    const oldMaskedPdfUrl = existing.maskedCvPdfUrl;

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

    if (cvFile) {
      const detectedCv = detectCvFileType(cvFile.buffer, cvFile.originalname);
      if (!detectedCv || detectedCv.kind === 'unsupported_doc') {
        if (uploaded?.publicId && uploaded.publicId !== oldPublicId) {
          await deleteImage(uploaded.publicId);
        }
        return res.status(400).json({ error: 'Uploaded CV file must be a valid PDF or DOCX.' });
      }
      if (!isCloudinaryConfigured()) {
        if (uploaded?.publicId && uploaded.publicId !== oldPublicId) {
          await deleteImage(uploaded.publicId);
        }
        return res.status(503).json({ error: 'CLOUDINARY_URL is not configured on the server.' });
      }
      try {
        const ext = detectedCv.kind === 'docx' ? 'docx' : 'pdf';
        const cvId = `${(data.candidateId || existing.candidateId).toLowerCase()}-cv.${ext}`;
        uploadedCv = await uploadRawBuffer(cvFile.buffer, { publicId: cvId });
        data.cvPdfUrl = uploadedCv.secureUrl;
        data.cvPdfPublicId = uploadedCv.publicId;
        data.cvPdfFilename = sanitizeCvFilename(
          cvFile.originalname,
          data.candidateId || existing.candidateId,
          detectedCv.kind,
        );
        data.cvMimeType = detectedCv.mimeType;
        data.cvFileHash = computeFileHash(cvFile.buffer);
      } catch (err) {
        if (uploaded?.publicId && uploaded.publicId !== oldPublicId) {
          await deleteImage(uploaded.publicId);
        }
        logger.error({ err: err.message }, 'Cloudinary CV upload failed on update');
        return res.status(502).json({ error: 'CV upload to Cloudinary failed.' });
      }
    } else if ('cvPdfUrl' in data && data.cvPdfUrl !== existing.cvPdfUrl) {
      data.cvPdfPublicId = null;
      data.cvMimeType = null;
      if (!data.cvPdfFilename) {
        data.cvPdfFilename = null;
      }
    }

    if (maskedCvFile) {
      const detectedMaskedCv = detectCvFileType(maskedCvFile.buffer, maskedCvFile.originalname);
      if (!detectedMaskedCv || detectedMaskedCv.kind === 'unsupported_doc') {
        if (uploaded?.publicId && uploaded.publicId !== oldPublicId) {
          await deleteImage(uploaded.publicId);
        }
        if (uploadedCv?.publicId && uploadedCv.publicId !== oldPdfPublicId) {
          await deleteImage(uploadedCv.publicId, { resourceType: 'raw' });
        }
        return res.status(400).json({ error: 'Uploaded Masked CV file must be a valid PDF or DOCX.' });
      }
      if (!isCloudinaryConfigured()) {
        if (uploaded?.publicId && uploaded.publicId !== oldPublicId) {
          await deleteImage(uploaded.publicId);
        }
        if (uploadedCv?.publicId && uploadedCv.publicId !== oldPdfPublicId) {
          await deleteImage(uploadedCv.publicId, { resourceType: 'raw' });
        }
        return res.status(503).json({ error: 'CLOUDINARY_URL is not configured on the server.' });
      }
      try {
        const ext = detectedMaskedCv.kind === 'docx' ? 'docx' : 'pdf';
        const maskedId = `${(data.candidateId || existing.candidateId).toLowerCase()}-masked-cv.${ext}`;
        uploadedMaskedCv = await uploadRawBuffer(maskedCvFile.buffer, { publicId: maskedId });
        data.maskedCvPdfUrl = uploadedMaskedCv.secureUrl;
        data.maskedCvPdfPublicId = uploadedMaskedCv.publicId;
        data.maskedCvPdfFilename = sanitizeCvFilename(
          maskedCvFile.originalname,
          `${data.candidateId || existing.candidateId}-masked`,
          detectedMaskedCv.kind,
        );
        data.maskedCvMimeType = detectedMaskedCv.mimeType;
      } catch (err) {
        if (uploaded?.publicId && uploaded.publicId !== oldPublicId) {
          await deleteImage(uploaded.publicId);
        }
        if (uploadedCv?.publicId && uploadedCv.publicId !== oldPdfPublicId) {
          await deleteImage(uploadedCv.publicId, { resourceType: 'raw' });
        }
        logger.error({ err: err.message }, 'Cloudinary Masked CV upload failed on update');
        return res.status(502).json({ error: 'Masked CV upload to Cloudinary failed.' });
      }
    } else if ('maskedCvPdfUrl' in data && data.maskedCvPdfUrl !== existing.maskedCvPdfUrl) {
      data.maskedCvPdfPublicId = null;
      data.maskedCvMimeType = null;
      if (!data.maskedCvPdfFilename) {
        data.maskedCvPdfFilename = null;
      }
    }

    Object.assign(existing, data);
    try {
      await existing.save();
    } catch (err) {
      if (uploaded?.publicId && uploaded.publicId !== oldPublicId) {
        await deleteImage(uploaded.publicId);
      }
      if (uploadedCv?.publicId && uploadedCv.publicId !== oldPdfPublicId) {
        await deleteImage(uploadedCv.publicId, { resourceType: 'raw' });
      }
      if (uploadedMaskedCv?.publicId && uploadedMaskedCv.publicId !== oldMaskedPdfPublicId) {
        await deleteImage(uploadedMaskedCv.publicId, { resourceType: 'raw' });
      }
      if (err?.code === 11000) {
        return res.status(409).json({ error: 'Candidate ID already exists.' });
      }
      logger.error({ err: err.message }, 'Failed to update candidate');
      return res.status(500).json({ error: 'Failed to update candidate.' });
    }

    const replacedImage =
      oldPublicId &&
      ((uploaded?.publicId && oldPublicId !== uploaded.publicId) ||
        (!uploaded && 'cvImageUrl' in data && data.cvImageUrl !== oldImageUrl));
    const replacedPdf =
      oldPdfPublicId &&
      ((uploadedCv?.publicId && oldPdfPublicId !== uploadedCv.publicId) ||
        (!uploadedCv && 'cvPdfUrl' in data && data.cvPdfUrl !== oldPdfUrl));
    const replacedMaskedPdf =
      oldMaskedPdfPublicId &&
      ((uploadedMaskedCv?.publicId && oldMaskedPdfPublicId !== uploadedMaskedCv.publicId) ||
        (!uploadedMaskedCv && 'maskedCvPdfUrl' in data && data.maskedCvPdfUrl !== oldMaskedPdfUrl));
    if (replacedImage) {
      await deleteImage(oldPublicId);
    }
    if (replacedPdf) {
      await deleteImage(oldPdfPublicId, { resourceType: 'raw' });
    }
    if (replacedMaskedPdf) {
      await deleteImage(oldMaskedPdfPublicId, { resourceType: 'raw' });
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
    if (deleted.maskedCvPdfPublicId) {
      await deleteImage(deleted.maskedCvPdfPublicId, { resourceType: 'raw' });
    }

    await GroupConfig.updateMany(
      { assignedCandidateIds: deleted.candidateId },
      { $pull: { assignedCandidateIds: deleted.candidateId } },
    );

    return res.json({ ok: true, candidateId: deleted.candidateId });
  });

  return router;
}
