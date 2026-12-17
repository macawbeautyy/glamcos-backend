/**
 * PartnerApplication — a service partner's application, filled in the
 * Partner App before any account exists.
 *
 * The applicant proves the phone number with an OTP, fills the sections
 * (saved as a draft between sessions), uploads the required document
 * images, accepts the partner terms and submits. Nothing here grants access:
 * only an admin approval creates/links the User + Provider records for this
 * phone number (see partnerApplicationController.approveApplication).
 */
const mongoose = require('mongoose');

const WEEKDAY = { from: String, to: String, off: Boolean };

const DocumentSchema = new mongoose.Schema(
  {
    key:         { type: String, required: true },   // matches a configured document type key
    label:       { type: String },
    storage:     { type: String, enum: ['firebase', 'cloudinary'], required: true },
    path:        { type: String, required: true },   // storage object path or Cloudinary URL
    contentType: { type: String },
    size:        { type: Number },
    uploadedAt:  { type: Date, default: Date.now },
  },
  { _id: false },
);

const HistorySchema = new mongoose.Schema(
  {
    action: {
      type: String,
      enum: ['created', 'submitted', 'resubmitted', 'changes_requested', 'approved', 'rejected', 'note'],
      required: true,
    },
    by:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }, // null = applicant
    note:   { type: String, default: '' },
    sections: [{ type: String }],
    at:     { type: Date, default: Date.now },
  },
  { _id: false },
);

const PartnerApplicationSchema = new mongoose.Schema(
  {
    phone: { type: String, required: true, unique: true }, // E.164, verified by OTP

    status: {
      type: String,
      enum: ['draft', 'submitted', 'changes_requested', 'approved', 'rejected'],
      default: 'draft',
      index: true,
    },

    personal: {
      fullName:    { type: String, trim: true, maxlength: 80 },
      email:       { type: String, trim: true, lowercase: true, maxlength: 120 },
      gender:      { type: String, enum: ['female', 'male', 'other', ''], default: '' },
      dateOfBirth: { type: Date },
    },

    professional: {
      partnerType:     { type: String, enum: ['individual', 'business', ''], default: '' },
      businessName:    { type: String, trim: true, maxlength: 120 },
      experienceYears: { type: Number, min: 0, max: 60 },
      bio:             { type: String, trim: true, maxlength: 500 },
      categories:      [{ type: mongoose.Schema.Types.ObjectId, ref: 'Category' }],
    },

    services: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Service' }],

    location: {
      city:         { type: String, trim: true, maxlength: 80 },
      address:      { type: String, trim: true, maxlength: 300 },
      pincode:      { type: String, trim: true, maxlength: 10 },
      latitude:     { type: Number },
      longitude:    { type: Number },
      serviceAreas: [{ type: mongoose.Schema.Types.ObjectId, ref: 'ServiceArea' }],
      radiusKm:     { type: Number, min: 1, max: 50, default: 10 },
    },

    workingHours: {
      mon: WEEKDAY, tue: WEEKDAY, wed: WEEKDAY, thu: WEEKDAY,
      fri: WEEKDAY, sat: WEEKDAY, sun: WEEKDAY,
    },

    bank: {
      accountHolderName: { type: String, trim: true, maxlength: 120 },
      bankName:          { type: String, trim: true, maxlength: 120 },
      accountNumber:     { type: String, trim: true, maxlength: 20, select: false },
      ifscCode:          { type: String, trim: true, uppercase: true, maxlength: 11 },
    },

    documents: [DocumentSchema],

    terms: {
      acceptedAt: { type: Date },
      version:    { type: String },
      ip:         { type: String },
    },

    submittedAt:     { type: Date },
    reviewNote:      { type: String, default: '' },   // rejection reason or requested changes
    changesSections: [{ type: String }],              // sections the admin asked to fix
    reviewedBy:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt:      { type: Date },

    user:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    provider: { type: mongoose.Schema.Types.ObjectId, ref: 'Provider', default: null },

    history: [HistorySchema],
  },
  { timestamps: true },
);

PartnerApplicationSchema.index({ status: 1, submittedAt: -1 });

module.exports = mongoose.model('PartnerApplication', PartnerApplicationSchema);
