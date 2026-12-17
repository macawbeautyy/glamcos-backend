const mongoose = require('mongoose');

const staffSchema = new mongoose.Schema({
  name:        { type: String, required: true, trim: true },
  role:        { type: String, default: 'Stylist', trim: true },
  bio:         { type: String, trim: true },
  specialties: [{ type: String }],
  color:       { type: String, default: '#7C3AED' },
}, { _id: true });

// Owner ID, GST certificate: private files, same storage as partner documents.
const documentSchema = new mongoose.Schema({
  key:         { type: String, required: true },
  label:       { type: String },
  storage:     { type: String, enum: ['firebase', 'cloudinary'], required: true },
  path:        { type: String, required: true },
  contentType: { type: String },
  size:        { type: Number },
  uploadedAt:  { type: Date, default: Date.now },
}, { _id: false });

/*
 * Status: draft (request approved, owner filling details in the Partner app)
 * -> pending (submitted, under review) -> approved | changes_requested | rejected.
 * Older applications from the customer app start at pending.
 */
const salonPartnerSchema = new mongoose.Schema({
  // Owner info
  ownerName:   { type: String, required: true, trim: true },
  phone:       { type: String, required: true, trim: true },
  email:       { type: String, trim: true, lowercase: true },
  userId:      { type: mongoose.Schema.Types.ObjectId, ref: 'User' },

  // Salon info
  salonName:   { type: String, required: true, trim: true },
  description: { type: String, trim: true },
  yearsOld:    { type: Number },
  openHours:   { type: String, default: '9:00 AM – 9:00 PM' },
  address:     { type: String, trim: true },
  area:        { type: String, trim: true },
  city:        { type: String, trim: true },
  pincode:     { type: String, trim: true },

  // Business info
  avgMonthlySale:  { type: Number },
  seatingCapacity: { type: Number },
  hasGst:      { type: Boolean, default: false },
  gstNumber:   { type: String, trim: true },
  services:    [{ type: String }],

  // Appointment booking
  enableBooking: { type: Boolean, default: true },

  // Map coordinates
  lat: { type: Number },
  lng: { type: Number },

  // Staff members (managed by owner after approval)
  staff: [staffSchema],

  // Salon images (base64 or URLs, max 6)
  images: [{ type: String }],

  // Registration in the Partner app
  documents: [documentSchema],
  bank: {
    accountHolderName: { type: String, trim: true, maxlength: 120 },
    bankName:          { type: String, trim: true, maxlength: 120 },
    accountNumber:     { type: String, trim: true, maxlength: 20, select: false },
    ifscCode:          { type: String, trim: true, uppercase: true, maxlength: 11 },
  },
  terms: { acceptedAt: Date, version: String },
  leadId:      { type: mongoose.Schema.Types.ObjectId, ref: 'PartnerLead' },
  submittedAt: { type: Date },
  // When the owner first saw the "Your salon is live" screen (shown once).
  liveWelcomeSeenAt: { type: Date },

  // Status
  status:     { type: String, enum: ['draft','pending','changes_requested','approved','rejected'], default: 'pending', index: true },
  adminNote:  { type: String },
  reviewedAt: { type: Date },
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

module.exports = mongoose.model('SalonPartner', salonPartnerSchema);
