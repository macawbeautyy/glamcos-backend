const mongoose = require('mongoose');

const BookingSchema = new mongoose.Schema({
  user:     { type: mongoose.Schema.Types.ObjectId, ref: 'User',     required: true },
  service:  { type: mongoose.Schema.Types.ObjectId, ref: 'Service',  required: true },
  services: {
    type: [{
      service: { type: mongoose.Schema.Types.ObjectId, ref: 'Service', required: true },
      quantity: { type: Number, min: 1, max: 10, default: 1 },
      unitPrice: { type: Number, min: 0, required: true },
      duration: { type: Number, min: 5, required: true },
    }],
    default: [],
  },
  requestFingerprint: { type: String },
  // Provider assigned to this booking (dual-role system)
  provider: { type: mongoose.Schema.Types.ObjectId, ref: 'Provider', default: null },
  declinedBy: {
    type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Provider' }],
    default: [],
    select: false,
  },
  dispatchStage: { type: Number, min: 0, max: 3, default: 0 },
  dispatchRadiusKm: { type: Number, min: 0, max: 20, default: 0 },
  dispatchLastNotifiedAt: { type: Date },
  notifiedProviders: {
    type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Provider' }],
    default: [],
    select: false,
  },
  stylist:  { type: mongoose.Schema.Types.ObjectId, ref: 'Stylist' },
  date:    { type: String, required: true },
  time:    { type: String, required: true },
  amount:  { type: Number, required: true },
  address:     { type: String },
  homeAddress: { type: String }, // Full text address for home-visit bookings
  notes:       { type: String },
  // Service mode: 'salon' (user visits) | 'home' (provider visits)
  serviceMode: { type: String, enum: ['salon', 'home'], default: 'salon' },
  bookingType: { type: String, enum: ['instant', 'scheduled'], default: 'scheduled' },
  status: {
    type: String,
    // reached = provider arrived at user location (verified by GPS proximity)
    enum: ['pending', 'confirmed', 'in-progress', 'reached', 'completed', 'cancelled'],
    default: 'pending',
  },
  paymentStatus: {
    type: String,
    enum: ['pending', 'paid', 'refunded'],
    default: 'pending',
  },
  paymentMode: {
    type: String,
    enum: ['pay_at_salon', 'pay_online'],
    default: 'pay_at_salon',
  },
  razorpayOrderId:   { type: String },
  razorpayPaymentId: { type: String },
  razorpaySignature: { type: String },
  cancelReason: { type: String },
  acceptedAt:  { type: Date },  // the professional took the booking
  onTheWayAt:  { type: Date },  // the professional set off (home visits)
  // Fee for cancelling after the professional set off (services/bookingCancel.js).
  cancellationFeePaise: { type: Number, default: 0 },
  cancellationFeeBy:    { type: String, enum: ['customer', 'partner', null], default: null },
  refundAmountPaise:    { type: Number },
  // Fee from an earlier cancelled booking, included in this booking's amount.
  previousFeePaise:     { type: Number, default: 0 },
  previousFeeReturned:  { type: Boolean, default: false }, // cancelled unpaid: owed again
  // Professionals who accepted, then cancelled; the booking went back to finding another.
  partnerCancels: {
    type: [{ provider: { type: mongoose.Schema.Types.ObjectId, ref: 'Provider' }, feePaise: Number, reason: String, at: Date, _id: false }],
    default: [],
    select: false,
  },
  cancelledBy: { type: String, enum: ['customer', 'partner', 'admin', 'system', null], default: null },

  // Online-payment bookings are not sent to partners until paid.
  awaitingPayment: { type: Boolean, default: false },

  // Money split fixed when the booking is made (services/partnerMoney.js), so a
  // later change to a service's % never changes an existing booking. Hidden
  // from customer responses; partners only ever see partnerEarningPaise.
  money: {
    type: {
      grossPaise:          { type: Number, default: 0 },
      platformSharePaise:  { type: Number, default: 0 },
      partnerEarningPaise: { type: Number, default: 0 },
      reservedPaise:       { type: Number, default: 0 },   // cover held for a pay-after-service job
      settledAs:           { type: String, enum: ['online', 'cash', null], default: null },
      settledAt:           { type: Date, default: null },
    },
    select: false,
    default: undefined,
  },
  // Customer gives this to the partner to finish the job (when switched on).
  completionCode: { type: String, select: false },
  completionCodeAttempts: { type: Number, default: 0, select: false },
  // Set when the professional starts the service (after entering the code);
  // both apps count down serviceMinutes from this moment.
  serviceStartedAt: { type: Date },
  serviceMinutes: { type: Number, min: 0 },
  completedAt: { type: Date },
  refundStatus: { type: String, enum: ['none', 'pending', 'refunded'], default: 'none' },
  refundReference: { type: String },
  // Customer GPS at time of booking — used for nearest-provider matching
  userLocation: {
    type:        { type: String, enum: ['Point'] },
    coordinates: [Number], // [longitude, latitude]
  },
  // User rating after service completion
  review: {
    rating:    { type: Number, min: 1, max: 5 },
    comment:   { type: String, maxlength: 500 },
    createdAt: { type: Date },
  },
}, { timestamps: true });

BookingSchema.index({ user: 1, createdAt: -1 });
BookingSchema.index({ status: 1 });
BookingSchema.index({ provider: 1, createdAt: -1 });
BookingSchema.index({ user: 1, requestFingerprint: 1, status: 1 });
BookingSchema.index({ userLocation: '2dsphere' });

module.exports = mongoose.model('Booking', BookingSchema);