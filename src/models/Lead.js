import mongoose from 'mongoose';

export const LEAD_TYPES = [
  'CV_REQUEST',
  'EMAIL_CV_REQUEST',
  'INTERVIEW_REQUEST',
  'NEED_ASSISTANCE',
  'HELP_SUPPORT',
  'CONTACT_US',
  'NO_MATCH_REQUIREMENT',
];

export const EMAIL_STATUSES = ['NOT_REQUESTED', 'SENT', 'FAILED', 'NOT_CONFIGURED'];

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
    groupJid: { type: String, default: '', trim: true },
    groupName: { type: String, default: '', trim: true },
    email: { type: String, default: '', trim: true, maxlength: 160 },
    ccEmails: { type: [String], default: [] },
    includeInterviewSlots: { type: Boolean, default: false },
    preferredInterviewSlot: { type: String, default: '', trim: true, maxlength: 300 },
    emailStatus: {
      type: String,
      enum: EMAIL_STATUSES,
      default: 'NOT_REQUESTED',
    },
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
