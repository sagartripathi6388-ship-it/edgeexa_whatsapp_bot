import mongoose from 'mongoose';

const repContactSubSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    role: { type: String, default: '', trim: true, maxlength: 120 },
    phone: { type: String, required: true, trim: true, maxlength: 40 },
    email: { type: String, default: '', trim: true, maxlength: 160 },
    hours: { type: String, default: '', trim: true, maxlength: 160 },
  },
  { _id: false },
);

const settingsSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'default' },
    rep: { type: repContactSubSchema, required: false },
    groupMenuMessage: { type: String, default: '', trim: true, maxlength: 1500 },
    lastConnectedPhone: { type: String, default: '', trim: true },
  },
  {
    timestamps: true,
  },
);

export const Settings = mongoose.models.Settings || mongoose.model('Settings', settingsSchema);
