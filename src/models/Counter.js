import mongoose from 'mongoose';
import { Candidate } from './Candidate.js';

const counterSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    seq: { type: Number, required: true, default: 100 },
  },
  { versionKey: false },
);

export const Counter = mongoose.models.Counter || mongoose.model('Counter', counterSchema);

const DEFAULT_BASE_SEQ = 100;

/**
 * Finds the highest numeric EMP-<num> suffix currently in the Candidate collection.
 */
export async function findMaxCandidateNumber() {
  const docs = await Candidate.find({}, { candidateId: 1 }).lean();
  let maxNum = DEFAULT_BASE_SEQ;
  for (const doc of docs) {
    const match = String(doc?.candidateId || '').match(/^EMP-(\d+)$/i);
    if (!match) continue;
    const num = Number(match[1]);
    if (Number.isFinite(num) && num > maxNum) {
      maxNum = num;
    }
  }
  return maxNum;
}

/**
 * Non-mutating peek at the next available EMP-XXX ID (used for form/preview hints).
 */
export async function peekNextCandidateId(offset = 0) {
  const [maxDb, counterDoc] = await Promise.all([
    findMaxCandidateNumber(),
    Counter.findById('candidateId').lean(),
  ]);
  const base = Math.max(maxDb, Number(counterDoc?.seq || DEFAULT_BASE_SEQ));
  return `EMP-${base + 1 + offset}`;
}

/**
 * Atomically reserves the next unique EMP-XXX ID, guaranteed >= existing max EMP-<num>.
 */
export async function allocateNextCandidateId() {
  const maxDb = await findMaxCandidateNumber();
  await Counter.findOneAndUpdate(
    { _id: 'candidateId' },
    { $max: { seq: maxDb } },
    { upsert: true },
  );
  const updated = await Counter.findOneAndUpdate(
    { _id: 'candidateId' },
    { $inc: { seq: 1 } },
    { returnDocument: 'after', upsert: true },
  ).lean();
  return `EMP-${updated.seq}`;
}
