import mongoose from 'mongoose';

export const SESSION_STATES = [
  'NEW',
  'MAIN_MENU',
  'AWAITING_REQUIREMENT',
  'AWAITING_NO_MATCH_ACTION',
  'AWAITING_NEXT_ACTION',
  'AWAITING_SUPPORT_QUERY',
];

const sessionSchema = new mongoose.Schema(
  {
    jid: { type: String, required: true, unique: true, trim: true },
    state: { type: String, enum: SESSION_STATES, default: 'NEW' },
    requirement: {
      raw: { type: String, default: '' },
      modules: { type: [String], default: [] },
      experienceMin: { type: Number, default: null },
      experienceMax: { type: Number, default: null },
      role: { type: String, default: '' },
    },
    matchedCandidateIds: { type: [String], default: [] },
    expiresAt: { type: Date, required: true },
  },
  {
    timestamps: true,
  },
);

sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const Session = mongoose.models.Session || mongoose.model('Session', sessionSchema);
