import mongoose from 'mongoose';

const businessOutcomeSchema = new mongoose.Schema(
  {
    module: { type: String, required: true, trim: true },
    description: { type: String, required: true, trim: true },
  },
  { _id: false },
);

const keyProjectSchema = new mongoose.Schema(
  {
    clientLocation: { type: String, default: '', trim: true },
    industry: { type: String, default: '', trim: true },
    products: { type: [String], default: [] },
    implementations: { type: String, default: '', trim: true },
    domainExpertise: { type: String, default: '', trim: true },
  },
  { _id: false },
);

const candidateSchema = new mongoose.Schema(
  {
    candidateId: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
    },
    name: { type: String, required: true, trim: true },
    platform: { type: String, default: 'ServiceNow', trim: true },
    platformNormalized: { type: String, default: 'servicenow', trim: true },
    title: { type: String, default: '', trim: true },
    roleLabel: { type: String, default: '', trim: true },
    roleTags: { type: [String], default: [] },
    modules: { type: [String], default: [] },
    modulesNormalized: { type: [String], default: [] },
    itExperience: { type: String, default: '', trim: true },
    serviceNowExperience: { type: String, default: '', trim: true },
    experienceYearsMin: { type: Number, required: true, min: 0, max: 60 },
    availability: { type: String, default: '', trim: true },
    location: { type: String, default: '', trim: true },
    workShift: { type: String, default: '', trim: true },
    // Confidential commercial field: included ONLY in outbound email content, never on WhatsApp.
    salaryRange: { type: String, default: '', trim: true, maxlength: 100 },
    certifications: { type: [String], default: [] },
    keyProject: { type: keyProjectSchema, default: () => ({}) },
    businessOutcomes: { type: [businessOutcomeSchema], default: [] },
    summary: { type: String, default: '', trim: true },
    cvImageUrl: { type: String, default: null, trim: true },
    cvImagePublicId: { type: String, default: null, trim: true },
    cvMediaType: { type: String, default: 'image/jpeg', trim: true },
    // Optional full CV file (PDF or DOCX) used EXCLUSIVELY in outbound emails (falls back to cvImageUrl when absent).
    cvPdfUrl: { type: String, default: null, trim: true },
    cvPdfPublicId: { type: String, default: null, trim: true },
    cvPdfFilename: { type: String, default: null, trim: true, maxlength: 160 },
    cvMimeType: { type: String, default: null, trim: true },
    cvFileHash: { type: String, default: null, trim: true, index: true },
    reviewStatus: {
      type: String,
      enum: ['APPROVED', 'PENDING_REVIEW'],
      default: 'APPROVED',
    },
    localSourceFile: { type: String, default: null, trim: true },
    active: { type: Boolean, default: true },
  },
  {
    timestamps: true,
  },
);

candidateSchema.index({ active: 1, platformNormalized: 1, modulesNormalized: 1, experienceYearsMin: 1 });

candidateSchema.pre('validate', function normalizeFields() {
  if (typeof this.platform === 'string') {
    const cleanPlatform = this.platform.trim() || 'ServiceNow';
    this.platform = cleanPlatform;
    this.platformNormalized = cleanPlatform.toLowerCase();
  }
  if (Array.isArray(this.modules)) {
    const cleaned = [...new Set(this.modules.map((m) => String(m).trim()).filter(Boolean))];
    this.modules = cleaned;
    this.modulesNormalized = cleaned.map((m) => m.toLowerCase());
  }
  if (Array.isArray(this.roleTags)) {
    this.roleTags = [...new Set(this.roleTags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))];
  }
  if (Array.isArray(this.certifications)) {
    this.certifications = [...new Set(this.certifications.map((c) => String(c).trim()).filter(Boolean))];
  }
});

export const Candidate = mongoose.models.Candidate || mongoose.model('Candidate', candidateSchema);
