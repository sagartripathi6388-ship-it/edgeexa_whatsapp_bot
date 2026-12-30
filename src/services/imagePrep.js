import sharp from 'sharp';
import { logger } from '../config/logger.js';

/**
 * Prepares a rendered PNG/image buffer for sharp WhatsApp delivery:
 * - Converts to high-quality JPEG (4:4:4 chroma subsampling so text stays crisp)
 *   flattened onto white (no transparent-alpha black artifacts).
 * - Supplies a crisp `jpegThumbnail` (base64, ~360px wide instead of Baileys' 32px blur)
 *   plus exact `width` and `height` so chat bubbles display sharply at the right ratio.
 */
export async function prepareWhatsAppImage(
  inputBuffer,
  {
    maxWidth = 1600,
    thumbWidth = 360,
    jpegQuality = 90,
    thumbQuality = 70,
    fallbackMimeType = 'image/png',
  } = {},
) {
  if (!Buffer.isBuffer(inputBuffer) || inputBuffer.length === 0) {
    return { image: inputBuffer, mimetype: fallbackMimeType };
  }

  try {
    const mainResult = await sharp(inputBuffer)
      .flatten({ background: '#FFFFFF' })
      .resize({ width: maxWidth, withoutEnlargement: true })
      .jpeg({ quality: jpegQuality, chromaSubsampling: '4:4:4', mozjpeg: true })
      .toBuffer({ resolveWithObject: true });

    const thumbBuffer = await sharp(mainResult.data)
      .resize({ width: thumbWidth, withoutEnlargement: true })
      .jpeg({ quality: thumbQuality })
      .toBuffer();

    return {
      image: mainResult.data,
      mimetype: 'image/jpeg',
      jpegThumbnail: thumbBuffer.toString('base64'),
      width: mainResult.info.width,
      height: mainResult.info.height,
    };
  } catch (err) {
    logger.warn({ err: err.message }, 'prepareWhatsAppImage failed; sending original image buffer');
    return { image: inputBuffer, mimetype: fallbackMimeType };
  }
}
