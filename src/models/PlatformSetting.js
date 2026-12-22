/**
 * PlatformSetting — singleton document holding marketplace-wide config.
 * Currently: commission % and payout holding period (days).
 * Designed so Razorpay Route can be layered on later without schema change.
 */
const mongoose = require('mongoose');

const PlatformSettingSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'global', unique: true, index: true },

    // % of each item subtotal the platform keeps
    commissionPercent: { type: Number, default: 10, min: 0, max: 100 },

    // Days after delivery before earnings become payable
    payoutHoldingDays: { type: Number, default: 7, min: 0, max: 60 },

    // Minimum amount a seller may request for payout
    minPayoutAmount: { type: Number, default: 100, min: 0 },

    // Future: 'manual' | 'razorpay_route'
    settlementMode: { type: String, enum: ['manual', 'razorpay_route'], default: 'manual' },

    // Partner onboarding: which documents an applicant must upload, and the
    // version of the partner terms they accept. Empty = use the defaults in
    // config/partnerOnboarding.js. Edited from the Admin Panel.
    partnerOnboarding: {
      documents: [{
        _id:      false,
        key:      { type: String, required: true, trim: true },
        label:    { type: String, required: true, trim: true },
        hint:     { type: String, trim: true, default: '' },
        required: { type: Boolean, default: true },
        active:   { type: Boolean, default: true },
      }],
      termsVersion: { type: String, trim: true, default: '' },
      termsUrl:     { type: String, trim: true, default: '' },
      supportPhone: { type: String, trim: true, default: '' },
      supportEmail: { type: String, trim: true, default: '' },
      // When on, only numbers with an approved "Become a Macaw Professional"
      // request (or an existing application/partner account) can start in
      // the Partner app. null = not set yet = on.
      inviteOnly:   { type: Boolean, default: null },
    },

    // Partner money rules for service bookings (Admin Panel > Settings).
    partnerMoney: {
      holdDays:                  { type: Number, default: 3, min: 0, max: 30 },
      minimumReservePaise:       { type: Number, default: 0, min: 0 },
      suggestedDepositPaise:     { type: Number, default: 200000, min: 0 },
      minPayoutPaise:            { type: Number, default: 10000, min: 0 },
      bankChangeCooldownHours:   { type: Number, default: 48, min: 0, max: 720 },
      requireCompletionCode:     { type: Boolean, default: false },
      unpaidOnlineCancelMinutes: { type: Number, default: 30, min: 5, max: 1440 },
      partnerReleaseCutoffHours: { type: Number, default: 2, min: 0, max: 48 },
      // Cancelling a home visit after the professional set off (either side).
      cancellationFeePaise:      { type: Number, default: 1000, min: 0, max: 100000 },
      freeCancelMinutes:         { type: Number, default: 2, min: 0, max: 60 }, // instant bookings, after acceptance
    },

    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

// Convenience: always fetch (or lazily create) the singleton
PlatformSettingSchema.statics.get = async function () {
  let doc = await this.findOne({ key: 'global' });
  if (!doc) doc = await this.create({ key: 'global' });
  return doc;
};

module.exports = mongoose.model('PlatformSetting', PlatformSettingSchema);
