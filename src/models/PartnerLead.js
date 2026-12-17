/**
 * PartnerLead — a "Become a Macaw Professional" request sent from the
 * customer app. Admins review it in the Admin Panel. Approving it lets that
 * phone number sign in to the Partner app, where the person completes the
 * full application (documents and terms) for final approval.
 */
const mongoose = require('mongoose');

const PartnerLeadSchema = new mongoose.Schema(
  {
    name:         { type: String, required: true, trim: true, maxlength: 80 },
    phone:        { type: String, required: true, trim: true, index: true }, // E.164
    city:         { type: String, required: true, trim: true, maxlength: 80 },
    // professional: a beautician / stylist. salon: a salon owner listing their salon.
    kind:         { type: String, enum: ['professional', 'salon'], default: 'professional', index: true },
    profession:   { type: String, required() { return this.kind !== 'salon'; }, trim: true, maxlength: 80 },
    gender:       { type: String, enum: ['female', 'male', 'other'], required() { return this.kind !== 'salon'; } },
    salonName:    { type: String, trim: true, maxlength: 120 },
    area:         { type: String, trim: true, maxlength: 120 },
    homeServices: { type: Boolean, default: false },
    source:       { type: String, default: 'customer_app', maxlength: 40 },
    user:         { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }, // signed-in customer, if any

    status: {
      type: String,
      enum: ['new', 'approved', 'rejected'],
      default: 'new',
      index: true,
    },
    reviewNote: { type: String, default: '', maxlength: 500 },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date },
    history: [{
      _id: false,
      action: { type: String, enum: ['submitted', 'approved', 'rejected', 'reopened'], required: true },
      by:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      note:   { type: String, default: '' },
      at:     { type: Date, default: Date.now },
    }],
  },
  { timestamps: true },
);

PartnerLeadSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('PartnerLead', PartnerLeadSchema);
