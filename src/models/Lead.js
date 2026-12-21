import mongoose from 'mongoose';

export const LEAD_TYPES = [
  'CV_REQUEST',
  'NEED_ASSISTANCE',
  'HELP_SUPPORT',
  'CONTACT_US',
  'NO_MATCH_REQUIREMENT',
];

export const LEAD_STATUSES = ['NEW', 'CONTACTED', 'CLOSED'];

const leadSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      required: true,
      enum: LEAD_TYPES,
      index: true,
    },
    phone: { type: String, required: true, trim: true },
    jid: { type: String, required: true, trim: true },
    pushName: { type: String, default: '', trim: true },
    requirement: {
      raw: { type: String, default: '' },
      modules: { type: [String], default: [] },
      experienceMin: { type: Number, default: null },
      experienceMax: { type: Number, default: null },
      role: { type: String, default: '' },
    },
    candidateIds: { type: [String], default: [] },
    queryText: { type: String, default: '', trim: true, maxlength: 2000 },
    notes: { type: String, default: '', trim: true, maxlength: 1000 },
    status: {
      type: String,
      enum: LEAD_STATUSES,
      default: 'NEW',
      index: true,
    },
  },
  {
    timestamps: true,
  },
);

leadSchema.index({ createdAt: -1 });

export const Lead = mongoose.models.Lead || mongoose.model('Lead', leadSchema);
