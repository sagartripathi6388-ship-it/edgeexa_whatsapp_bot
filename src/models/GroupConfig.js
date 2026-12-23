import mongoose from 'mongoose';

export const GROUP_REPLY_MODES = ['dm', 'group'];

const groupConfigSchema = new mongoose.Schema(
  {
    jid: { type: String, required: true, unique: true, trim: true },
    name: { type: String, default: '', trim: true, maxlength: 200 },
    enabled: { type: Boolean, default: false, index: true },
    replyMode: { type: String, enum: GROUP_REPLY_MODES, default: 'dm' },
    showAllCandidates: { type: Boolean, default: true },
    assignedCandidateIds: { type: [String], default: [] },
    ccEmails: { type: [String], default: [] },
  },
  {
    timestamps: true,
  },
);

export const GroupConfig =
  mongoose.models.GroupConfig || mongoose.model('GroupConfig', groupConfigSchema);
