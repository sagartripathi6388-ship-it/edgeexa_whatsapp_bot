import mongoose from 'mongoose';

export const GROUP_REPLY_MODES = ['dm', 'group'];
export const GROUP_MODES = ['client', 'intake'];

const groupConfigSchema = new mongoose.Schema(
  {
    ownerPhone: { type: String, default: '', trim: true, index: true },
    jid: { type: String, required: true, trim: true },
    name: { type: String, default: '', trim: true, maxlength: 200 },
    mode: { type: String, enum: GROUP_MODES, default: 'client', index: true },
    enabled: { type: Boolean, default: false, index: true },
    replyMode: { type: String, enum: GROUP_REPLY_MODES, default: 'group' },
    showAllCandidates: { type: Boolean, default: true },
    assignedCandidateIds: { type: [String], default: [] },
    ccEmails: { type: [String], default: [] },
    spokespersonId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Spokesperson',
      default: null,
      index: true,
    },
    // Internal HR / CV Intake group upload permissions (normalized phone digits).
    intakeAllowedPhones: { type: [String], default: [] },
    intakeAllowFromMe: { type: Boolean, default: true },
  },
  {
    timestamps: true,
  },
);

groupConfigSchema.index({ ownerPhone: 1, jid: 1 }, { unique: true });
// Enforce strictly one HR / CV Intake group per connected WhatsApp account.
groupConfigSchema.index(
  { ownerPhone: 1, mode: 1 },
  { unique: true, partialFilterExpression: { mode: 'intake' } },
);

export const GroupConfig =
  mongoose.models.GroupConfig || mongoose.model('GroupConfig', groupConfigSchema);
