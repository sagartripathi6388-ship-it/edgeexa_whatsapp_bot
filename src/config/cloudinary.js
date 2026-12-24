import { v2 as cloudinary } from 'cloudinary';
import { logger } from './logger.js';

let configured = false;
let targetFolder = 'edgeexa/candidates';

export function configureCloudinary(cloudinaryUrl, folder = 'edgeexa/candidates') {
  targetFolder = folder.trim().replace(/^\/+|\/+$/g, '') || 'edgeexa/candidates';

  if (!cloudinaryUrl) {
    configured = false;
    logger.warn('CLOUDINARY_URL is not set. Image uploads are disabled until configured.');
    return false;
  }

  let parsed;
  try {
    parsed = new URL(cloudinaryUrl);
  } catch {
    throw new Error('CLOUDINARY_URL must be a valid cloudinary://<api_key>:<api_secret>@<cloud_name> URL.');
  }

  if (parsed.protocol !== 'cloudinary:' || !parsed.username || !parsed.password || !parsed.hostname) {
    throw new Error('CLOUDINARY_URL is missing protocol, api_key, api_secret, or cloud_name.');
  }

  cloudinary.config({
    cloud_name: decodeURIComponent(parsed.hostname),
    api_key: decodeURIComponent(parsed.username),
    api_secret: decodeURIComponent(parsed.password),
    secure: true,
  });

  configured = true;
  return true;
}

export function isCloudinaryConfigured() {
  return configured;
}

/**
 * Streams an image buffer directly to Cloudinary without writing temporary files.
 * @param {Buffer} buffer
 * @param {object} [options]
 * @param {string} [options.publicId]
 * @returns {Promise<{ secureUrl: string, publicId: string, bytes: number, format: string }>}
 */
export function uploadImageBuffer(buffer, { publicId } = {}) {
  if (!configured) {
    throw new Error('Cloudinary is not configured. Set CLOUDINARY_URL in .env.');
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Cannot upload an empty image buffer.');
  }

  return new Promise((resolve, reject) => {
    const uploadOptions = {
      folder: targetFolder,
      resource_type: 'image',
      overwrite: true,
      allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    };

    if (publicId) {
      uploadOptions.public_id = publicId;
    }

    const stream = cloudinary.uploader.upload_stream(uploadOptions, (error, result) => {
      if (error || !result?.secure_url) {
        return reject(error || new Error('Cloudinary upload returned no secure_url.'));
      }
      resolve({
        secureUrl: result.secure_url,
        publicId: result.public_id,
        bytes: result.bytes,
        format: result.format,
      });
    });

    stream.end(buffer);
  });
}

export function uploadRawBuffer(buffer, { publicId, folderSuffix = 'pdfs' } = {}) {
  if (!configured) {
    throw new Error('Cloudinary is not configured. Set CLOUDINARY_URL in .env.');
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Cannot upload an empty PDF buffer.');
  }

  return new Promise((resolve, reject) => {
    const uploadOptions = {
      folder: folderSuffix ? `${targetFolder}/${folderSuffix}` : targetFolder,
      resource_type: 'raw',
      overwrite: true,
    };

    if (publicId) {
      uploadOptions.public_id = publicId;
    }

    const stream = cloudinary.uploader.upload_stream(uploadOptions, (error, result) => {
      if (error || !result?.secure_url) {
        return reject(error || new Error('Cloudinary PDF upload returned no secure_url.'));
      }
      resolve({
        secureUrl: result.secure_url,
        publicId: result.public_id,
        bytes: result.bytes,
      });
    });

    stream.end(buffer);
  });
}

export async function deleteImage(publicId, { resourceType = 'image' } = {}) {
  if (!configured || !publicId) {
    return;
  }
  try {
    await cloudinary.uploader.destroy(publicId, { resource_type: resourceType });
  } catch (err) {
    // Log cleanup failures without blocking the caller's delete/update flow.
    logger.warn({ err: err.message, publicId, resourceType }, 'Failed to delete old Cloudinary asset');
  }
}
