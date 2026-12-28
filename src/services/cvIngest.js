import { deleteImage, isCloudinaryConfigured, uploadRawBuffer } from '../config/cloudinary.js';
import { logger } from '../config/logger.js';
import { Candidate } from '../models/Candidate.js';
import { allocateNextCandidateId } from '../models/Counter.js';
import { findDuplicateCandidate } from './cvDedupe.js';
import { computeFileHash, extractCandidateFromCv } from './cvExtractor.js';

/**
 * Shared CV ingestion pipeline for WhatsApp HR / CV Intake group.
 * Enforces: validate -> Layer 1 hash dedupe -> extract -> Layer 2 data dedupe
 * -> Cloudinary raw upload -> atomic EMP-XXX Counter -> MongoDB Candidate create.
 * Rolls back Cloudinary upload cleanly if DB creation fails.
 */
export async function ingestCvForNewCandidate({
  buffer,
  filename,
  geminiConfig = {},
  active = true,
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { status: 'invalid', error: 'CV file is empty.' };
  }

  // Layer 1 check before calling Gemini / uploading to Cloudinary (saves tokens & time).
  const preliminaryHash = computeFileHash(buffer);
  const hashDup = await findDuplicateCandidate({ cvFileHash: preliminaryHash });
  if (hashDup) {
    return { status: 'duplicate', duplicate: hashDup };
  }

  let parsed;
  try {
    parsed = await extractCandidateFromCv({
      buffer,
      filename,
      apiKey: geminiConfig.apiKey || '',
      model: geminiConfig.model || 'gemini-3.5-flash-lite',
    });
  } catch (err) {
    return { status: 'invalid', error: err.message || 'Could not parse CV file.' };
  }

  const ext = parsed.extracted || {};
  const modules = Array.isArray(ext.modules) && ext.modules.length > 0 ? ext.modules : [];
  const cleanName = String(ext.name || '').trim();
  if (!cleanName || cleanName.length < 2) {
    return {
      status: 'invalid',
      error: 'Could not detect the candidate name from this CV. Please add it manually via the Admin Panel.',
    };
  }
  if (modules.length === 0) {
    return {
      status: 'invalid',
      error: 'Could not detect any platform modules from this CV. Please add it manually via the Admin Panel.',
    };
  }

  // Layer 2 check (same employee uploaded in a different format/version).
  const dataDup = await findDuplicateCandidate({
    cvFileHash: parsed.cvFileHash,
    name: cleanName,
    platform: ext.platform || 'ServiceNow',
    modules,
    experienceYearsMin: ext.experienceYearsMin ?? 0,
  });
  if (dataDup) {
    return { status: 'duplicate', duplicate: dataDup };
  }

  const candidateId = await allocateNextCandidateId();
  let uploadedCv = null;
  const docData = {
    candidateId,
    name: cleanName,
    platform: ext.platform || 'ServiceNow',
    title: ext.title || modules.slice(0, 2).join('/'),
    roleLabel: ext.roleLabel || `${ext.platform || 'ServiceNow'} Specialist`,
    roleTags: Array.isArray(ext.roleTags) ? ext.roleTags : [],
    modules,
    itExperience: ext.itExperience || `${ext.experienceYearsMin ?? 0}+ Years`,
    serviceNowExperience: ext.serviceNowExperience || `${ext.experienceYearsMin ?? 0}+ Years`,
    experienceYearsMin: Number(ext.experienceYearsMin ?? 0),
    availability: ext.availability || 'Immediate',
    location: ext.location || '',
    workShift: ext.workShift || '',
    salaryRange: ext.salaryRange || '',
    certifications: Array.isArray(ext.certifications) ? ext.certifications : [],
    keyProject: ext.keyProject || {},
    businessOutcomes: Array.isArray(ext.businessOutcomes) ? ext.businessOutcomes : [],
    summary: ext.summary || '',
    cvFileHash: parsed.cvFileHash,
    cvMimeType: parsed.mimeType,
    cvPdfFilename: parsed.sanitizedFilename,
    reviewStatus: active ? 'APPROVED' : 'PENDING_REVIEW',
    active,
  };

  if (isCloudinaryConfigured()) {
    try {
      const fileExt = parsed.kind === 'docx' ? 'docx' : 'pdf';
      uploadedCv = await uploadRawBuffer(buffer, {
        publicId: `${candidateId.toLowerCase()}-cv.${fileExt}`,
      });
      docData.cvPdfUrl = uploadedCv.secureUrl;
      docData.cvPdfPublicId = uploadedCv.publicId;
    } catch (err) {
      logger.error({ err: err.message, candidateId }, 'Cloudinary upload failed during WhatsApp CV intake');
      return {
        status: 'error',
        error: 'Cloud storage upload failed while saving the CV. Please try again or upload via the Admin Panel.',
      };
    }
  } else {
    logger.warn({ candidateId }, 'CLOUDINARY_URL unset; saving candidate from WhatsApp without cloud file');
  }

  try {
    const created = await Candidate.create(docData);
    return {
      status: 'created',
      candidate: created.toObject ? created.toObject() : created,
      warnings: parsed.warnings || [],
      extractionMode: parsed.extractionMode,
    };
  } catch (err) {
    if (uploadedCv?.publicId) {
      await deleteImage(uploadedCv.publicId, { resourceType: 'raw' });
    }
    if (err?.code === 11000) {
      return {
        status: 'error',
        error: 'A conflict occurred while assigning Employee ID. Please try sending the CV again.',
      };
    }
    logger.error({ err: err.message, candidateId }, 'Failed to save candidate from WhatsApp CV intake');
    return {
      status: 'error',
      error: 'Could not save the employee record right now. Please try again or add via the Admin Panel.',
    };
  }
}
