const mongoose = require('mongoose');

const bookingReservationSchema = new mongoose.Schema({
  _id: { type: String },
  provider: { type: mongoose.Schema.Types.ObjectId, ref: 'Provider', required: true },
  date: { type: String, required: true },
  expiresAt: { type: Date, required: true },
  reservations: {
    type: [{
      bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true },
      requestFingerprint: { type: String },
      startMinute: { type: Number, required: true },
      endMinute: { type: Number, required: true },
    }],
    default: [],
  },
}, { timestamps: true });

bookingReservationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('BookingReservation', bookingReservationSchema);
