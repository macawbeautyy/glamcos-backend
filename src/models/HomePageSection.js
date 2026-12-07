const mongoose = require('mongoose');

const HomePageSectionSchema = new mongoose.Schema({
  draftType: {
    type: String,
    enum: ['hero_banner', 'category_grid', 'service_collection', 'promotional_banner', 'brand_footer', 'custom'],
    required: true,
  },
  publishedType: {
    type: String,
    enum: ['hero_banner', 'category_grid', 'service_collection', 'promotional_banner', 'brand_footer', 'custom'],
    default: null,
  },
  draftContent: { type: mongoose.Schema.Types.Mixed, default: {} },
  publishedContent: { type: mongoose.Schema.Types.Mixed, default: null },
  sortOrder: { type: Number, default: 0, index: true },
  isActive: { type: Boolean, default: true, index: true },
  isPublished: { type: Boolean, default: false, index: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  publishedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  publishedAt: { type: Date, default: null },
}, { timestamps: true });

HomePageSectionSchema.index({ isActive: 1, isPublished: 1, sortOrder: 1 });

module.exports = mongoose.model('HomePageSection', HomePageSectionSchema);
