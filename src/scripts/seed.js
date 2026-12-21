import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureCloudinary, uploadImageBuffer } from '../config/cloudinary.js';
import { connectDb, disconnectDb } from '../config/db.js';
import { loadEnv } from '../config/env.js';
import { logger } from '../config/logger.js';
import { Candidate } from '../models/Candidate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..', '..');

async function main() {
  const uploadImages = process.argv.includes('--upload-images');
  const config = loadEnv();

  if (!config.mongoUri) {
    throw new Error('MONGODB_URI is required to run the seed script.');
  }

  const cloudinaryReady = uploadImages
    ? configureCloudinary(config.cloudinaryUrl, config.cloudinaryFolder)
    : false;

  if (uploadImages && !cloudinaryReady) {
    throw new Error('CLOUDINARY_URL is required when passing --upload-images.');
  }

  await connectDb(config.mongoUri);

  const jsonPath = path.join(projectRoot, 'candidates.json');
  const raw = await fs.readFile(jsonPath, 'utf8');
  const records = JSON.parse(raw);

  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('candidates.json must contain a non-empty array of candidates.');
  }

  for (const record of records) {
    const doc = { ...record };

    if (uploadImages && doc.localSourceFile) {
      const resolvedFile = path.resolve(projectRoot, doc.localSourceFile);
      if (!resolvedFile.startsWith(projectRoot + path.sep)) {
        throw new Error(`Unsafe localSourceFile path rejected: ${doc.localSourceFile}`);
      }
      const buffer = await fs.readFile(resolvedFile);
      const result = await uploadImageBuffer(buffer, {
        publicId: doc.candidateId.toLowerCase(),
      });
      doc.cvImageUrl = result.secureUrl;
      doc.cvImagePublicId = result.publicId;
      logger.info({ candidateId: doc.candidateId, url: result.secureUrl }, 'Uploaded candidate CV image');
    }

    if (!uploadImages && doc.cvImageUrl == null) {
      delete doc.cvImageUrl;
    }

    await Candidate.findOneAndUpdate(
      { candidateId: doc.candidateId },
      { $set: doc },
      { upsert: true, returnDocument: 'after', runValidators: true },
    );
    logger.info({ candidateId: doc.candidateId, name: doc.name }, 'Upserted candidate into MongoDB');
  }

  logger.info({ count: records.length }, 'Seed complete');
}

main()
  .catch((err) => {
    logger.error({ err: err.message }, 'Seed failed');
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDb();
  });
