import mongoose from 'mongoose';

const clientSchema = new mongoose.Schema(
  {
    phoneDigits: { type: String, required: true, unique: true, trim: true },
    phone: { type: String, required: true, trim: true },
    name: { type: String, default: '', trim: true, maxlength: 120 },
    email: { type: String, required: true, trim: true, lowercase: true, maxlength: 160 },
    source: { type: String, enum: ['admin', 'whatsapp'], default: 'admin' },
  },
  {
    timestamps: true,
  },
);

clientSchema.index({ email: 1 });
clientSchema.index({ updatedAt: -1 });

export const Client = mongoose.models.Client || mongoose.model('Client', clientSchema);
