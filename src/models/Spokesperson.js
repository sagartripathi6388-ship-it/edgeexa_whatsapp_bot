import mongoose from 'mongoose';

const spokespersonSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    email: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
      maxlength: 160,
    },
    phone: { type: String, default: '', trim: true, maxlength: 40 },
    active: { type: Boolean, default: true, index: true },
  },
  {
    timestamps: true,
  },
);

export const Spokesperson =
  mongoose.models.Spokesperson || mongoose.model('Spokesperson', spokespersonSchema);
