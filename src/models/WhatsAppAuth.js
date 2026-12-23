import mongoose from 'mongoose';

// Dedicated internal collection storing Baileys auth creds/keys serialized via BufferJSON.
// Never expose this collection via any HTTP route.
const whatsappAuthSchema = new mongoose.Schema(
  {
    sessionId: { type: String, required: true, default: 'default', trim: true },
    key: { type: String, required: true, trim: true },
    value: { type: String, required: true },
  },
  {
    timestamps: true,
    collection: 'whatsapp_auth',
  },
);

whatsappAuthSchema.index({ sessionId: 1, key: 1 }, { unique: true });

export const WhatsAppAuth =
  mongoose.models.WhatsAppAuth || mongoose.model('WhatsAppAuth', whatsappAuthSchema);
