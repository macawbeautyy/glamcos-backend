const mongoose = require('mongoose');

const SECTION_TYPES = [
  'overview',
  'image_grid',
  'setup_at_home',
  'ambience',
  'products',
  'procedure',
  'care',
  'things_to_know',
  'faq',
  'gallery',
  'video',
  'text',
  'banner',
  'custom',
];

const DetailSectionSchema = new mongoose.Schema({
  key: { type: String, required: true, trim: true, maxlength: 80 },
  type: { type: String, enum: SECTION_TYPES, required: true },
  title: { type: String, required: true, trim: true, maxlength: 120 },
  content: { type: mongoose.Schema.Types.Mixed, default: {} },
  enabled: { type: Boolean, default: true },
  order: { type: Number, min: 0, default: 0 },
}, { _id: false });

const ServiceContentSchema = new mongoose.Schema({
  service: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Service',
    required: true,
    unique: true,
  },
  draftSections: { type: [DetailSectionSchema], default: [] },
  publishedSections: { type: [DetailSectionSchema], default: [] },
  draftQuickDetailEnabled: { type: Boolean, default: true },
  publishedQuickDetailEnabled: { type: Boolean, default: true },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  publishedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  publishedAt: { type: Date, default: null },
}, { timestamps: true });

module.exports = mongoose.model('ServiceContent', ServiceContentSchema);
