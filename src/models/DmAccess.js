import mongoose from 'mongoose';

export const DM_ACCESS_STATUSES = ['PENDING', 'APPROVED', 'BLOCKED'];
export const DM_APPROVAL_SOURCES = ['MANUAL', 'REQUEST', 'GROUP_AUTO', 'OPEN_DM'];

const dmAccessSchema = new mongoose.Schema(
  {
    phoneDigits: { type: String, required: true, unique: true, trim: true },
    phone: { type: String, required: true, trim: true },
    name: { type: String, default: '', trim: true, maxlength: 120 },
    email: { type: String, default: '', trim: true, lowercase: true, maxlength: 160 },
    status: {
      type: String,
      enum: DM_ACCESS_STATUSES,
      default: 'PENDING',
      index: true,
    },
    approvalSource: {
      type: String,
      enum: DM_APPROVAL_SOURCES,
      default: 'MANUAL',
    },
    sourceGroupNames: { type: [String], default: [] },
    sourceGroupJids: { type: [String], default: [] },
    lastQuery: { type: String, default: '', trim: true, maxlength: 1000 },
    statusCheckCount: { type: Number, default: 0, min: 0 },
    statusCheckDate: { type: String, default: '', trim: true },
    statusCheckTimestamps: { type: [Date], default: [] },
    // Per-user profile scoping when approved for DM access outside a client group.
    showAllCandidates: { type: Boolean, default: true },
    assignedCandidateIds: { type: [String], default: [] },
    spokespersonId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Spokesperson',
      default: null,
    },
    ccEmails: { type: [String], default: [] },
  },
  {
    timestamps: true,
  },
);

dmAccessSchema.index({ updatedAt: -1 });

export const DmAccess = mongoose.models.DmAccess || mongoose.model('DmAccess', dmAccessSchema);
