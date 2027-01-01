import mongoose from 'mongoose';

export const SESSION_STATES = [
  'NEW',
  'MAIN_MENU',
  'GROUP_MENU',
  'AWAITING_REQUIREMENT',
  'AWAITING_NO_MATCH_ACTION',
  'AWAITING_NEXT_ACTION',
  'AWAITING_SHORTLIST',
  'AWAITING_INTERVIEW_PROMPT',
  'AWAITING_INTERVIEW_TARGET',
  'AWAITING_INTERVIEW_SLOT',
  'AWAITING_CALENDAR_INVITE',
  'AWAITING_EMAIL_CONFIRM',
  'AWAITING_EMAIL',
  'AWAITING_EMAIL_OTP',
  'AWAITING_EXTRA_EMAILS',
  'AWAITING_SPECIFIC_INSTRUCTIONS',
  'AWAITING_SUPPORT_QUERY',
  'AWAITING_DM_ACCESS_QUERY',
  'AWAITING_DM_ACCESS_OTP',
  'AWAITING_DM_GROUP_CHOICE',
  'INTAKE_MENU',
  'INTAKE_AWAITING_CV',
  'INTAKE_SNAPSHOT_LOOKUP',
];

const sessionSchema = new mongoose.Schema(
  {
    jid: { type: String, required: true, unique: true, trim: true },
    targetJid: { type: String, default: '', trim: true },
    mentionJid: { type: String, default: '', trim: true },
    sourceGroupJid: { type: String, default: '', trim: true },
    dmGroupOptionJids: { type: [String], default: [] },
    dmAccessDraft: {
      name: { type: String, default: '', trim: true, maxlength: 120 },
      email: { type: String, default: '', trim: true, lowercase: true, maxlength: 160 },
      query: { type: String, default: '', trim: true, maxlength: 1000 },
    },
    replyMode: { type: String, enum: ['dm', 'group'], default: 'dm' },
    state: { type: String, enum: SESSION_STATES, default: 'NEW' },
    requirement: {
      raw: { type: String, default: '' },
      platform: { type: String, default: '' },
      modules: { type: [String], default: [] },
      experienceMin: { type: Number, default: null },
      experienceMax: { type: Number, default: null },
      role: { type: String, default: '' },
    },
    matchedCandidateIds: { type: [String], default: [] },
    snapshotPage: { type: Number, default: 0 },
    selectedCandidateIds: { type: [String], default: [] },
    emailTargetIds: { type: [String], default: [] },
    includeInterviewSlots: { type: Boolean, default: false },
    preferredInterviewSlot: { type: String, default: '', trim: true, maxlength: 500 },
    wantsCalendarInvite: { type: Boolean, default: null },
    extraEmails: { type: [String], default: [] },
    pendingOtpEmail: { type: String, default: '', trim: true, lowercase: true, maxlength: 160 },
    savedEmail: { type: String, default: '', trim: true, maxlength: 160 },
    // Bounded stack (max 6) of prior menu snapshots so "back" re-renders exact content.
    navHistory: { type: [mongoose.Schema.Types.Mixed], default: [] },
    pausedUntil: { type: Date, default: null },
    pendingResumeChoice: { type: Boolean, default: false },
    extendCount: { type: Number, default: 0, min: 0 },
    warnedAt: { type: Date, default: null },
    // Logical inactivity expiry checked by the bot sweeper (triggers Thank You message).
    expiresAt: { type: Date, required: true },
    // Longer TTL deadline for MongoDB cleanup so docs aren't deleted before the expiry message sends.
    cleanupAt: { type: Date, required: true },
  },
  {
    timestamps: true,
  },
);

sessionSchema.index({ state: 1, expiresAt: 1 });
sessionSchema.index({ cleanupAt: 1 }, { expireAfterSeconds: 0 });

export const Session = mongoose.models.Session || mongoose.model('Session', sessionSchema);
