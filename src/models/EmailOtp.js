import mongoose from 'mongoose';

const emailOtpSchema = new mongoose.Schema(
  {
    phoneDigits: { type: String, required: true, trim: true },
    email: { type: String, required: true, trim: true, lowercase: true, maxlength: 160 },
    // Stored as salted HMAC-SHA256 only (never plaintext OTP).
    otpHash: { type: String, required: true },
    salt: { type: String, required: true },
    attempts: { type: Number, default: 0, min: 0 },
    sendTimestamps: { type: [Date], default: [] },
    lastSentAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    // Retain sendTimestamps for 1 hour even after the 10-min OTP expires so resend limits hold.
    cleanupAt: { type: Date, required: true },
  },
  {
    timestamps: true,
  },
);

emailOtpSchema.index({ phoneDigits: 1, email: 1 }, { unique: true });
emailOtpSchema.index({ cleanupAt: 1 }, { expireAfterSeconds: 0 });

export const EmailOtp = mongoose.models.EmailOtp || mongoose.model('EmailOtp', emailOtpSchema);
