import mongoose from 'mongoose';

const verifiedEmailSchema = new mongoose.Schema(
  {
    phoneDigits: { type: String, required: true, trim: true },
    email: { type: String, required: true, trim: true, lowercase: true, maxlength: 160 },
    verifiedAt: { type: Date, default: Date.now },
  },
  {
    timestamps: true,
  },
);

// Bind verification strictly to (WhatsApp phone, email) so users cannot reuse others' verifications.
verifiedEmailSchema.index({ phoneDigits: 1, email: 1 }, { unique: true });

export const VerifiedEmail =
  mongoose.models.VerifiedEmail || mongoose.model('VerifiedEmail', verifiedEmailSchema);
