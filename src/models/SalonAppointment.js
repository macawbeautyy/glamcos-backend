const mongoose = require('mongoose');

const salonAppointmentSchema = new mongoose.Schema({
  partnerId:   { type: mongoose.Schema.Types.ObjectId, ref: 'SalonPartner', required: true },
  userId:      { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  userName:    { type: String, required: true },
  userPhone:   { type: String, required: true },
  service:     { type: String, required: true },
  date:        { type: String, required: true },
  timeSlot:    { type: String, required: true },
  status:      { type: String, enum: ['booked','confirmed','completed','cancelled'], default: 'booked' },
  note:        { type: String },
  ownerSeen:   { type: Boolean, default: false },
  // Razorpay payment
  paid:        { type: Boolean, default: false },
  tokenAmount: { type: Number, default: 0 },
  paymentId:   { type: String },   // razorpay_payment_id
  orderId:     { type: String },   // razorpay_order_id
  // Which seat of the slot this booking holds (1..seats). Cleared when the
  // booking is cancelled, so the seat can be booked again.
  seat:        { type: Number },
}, { timestamps: true });

// One booking per seat per slot. A slot takes as many bookings as the salon
// has seats; the old one-booking-per-slot index is dropped at start-up
// (src/config/database.js).
salonAppointmentSchema.index(
  { partnerId: 1, date: 1, timeSlot: 1, seat: 1 },
  { unique: true, partialFilterExpression: { seat: { $exists: true } }, name: 'salon_slot_seat_unique' },
);
salonAppointmentSchema.index({ partnerId: 1, date: 1, status: 1 });
// One payment can pay for one booking only.
salonAppointmentSchema.index({ paymentId: 1 }, { unique: true, partialFilterExpression: { paymentId: { $type: 'string' } } });

module.exports = mongoose.model('SalonAppointment', salonAppointmentSchema);
