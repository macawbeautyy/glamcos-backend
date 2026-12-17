const SalonPartner     = require('../models/SalonPartner');
const SalonAppointment = require('../models/SalonAppointment');
const Razorpay         = require('razorpay');
const crypto           = require('crypto');
const { Notif }        = require('../services/notifications');
const { seatsOf, slotTimes, isValidDate } = require('../services/salonSlots');

// Token paid online to hold a salon slot, in paise (₹1). Set by the server,
// never by the app.
const TOKEN_PAISE = 100;
const ACTIVE = { $ne: 'cancelled' };

function getRazorpay() {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    console.error('[payments] RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not set');
    const err = new Error('Online payments are not available right now. Please try again later.');
    err.status = 503;
    throw err;
  }
  return new Razorpay({
    key_id:     process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
}

const httpError = (status, message) => Object.assign(new Error(message), { status });

/** The salon, open for booking, or a 404. */
async function bookableSalon(partnerId) {
  if (!/^[a-f\d]{24}$/i.test(String(partnerId || ''))) throw httpError(404, 'Salon not found or not taking bookings.');
  const partner = await SalonPartner.findOne({ _id: partnerId, status: 'approved', enableBooking: true });
  if (!partner) throw httpError(404, 'Salon not found or not taking bookings.');
  return partner;
}

/** Throws unless the time is a bookable start time with a seat left. */
async function assertSlotOpen(partner, date, timeSlot) {
  if (!isValidDate(date)) throw httpError(400, 'Choose a valid date.');
  const { closed, times } = slotTimes(partner, date);
  if (closed) throw httpError(409, 'The salon is closed on this day. Please pick another date.');
  const slot = times.find((t) => t.time === timeSlot);
  if (!slot) throw httpError(400, 'Choose one of the salon\'s time slots.');
  if (slot.past) throw httpError(409, 'That time has already passed. Please pick another slot.');
  const taken = await SalonAppointment.countDocuments({ partnerId: partner._id, date, timeSlot, status: ACTIVE });
  if (taken >= seatsOf(partner)) throw httpError(409, 'This slot is full. Please pick another time.');
}

/**
 * Create the booking on the first free seat. The unique (slot, seat) index
 * makes two customers racing for the last seat end with one booking, never two.
 */
async function createOnFreeSeat(partner, fields) {
  const seats = seatsOf(partner);
  for (let seat = 1; seat <= seats; seat += 1) {
    try {
      return await SalonAppointment.create({ ...fields, partnerId: partner._id, seat });
    } catch (err) {
      if (err.code !== 11000) throw err;
      if (err.keyPattern && err.keyPattern.paymentId) throw httpError(409, 'This payment was already used for a booking.');
      // That seat is taken: try the next one.
    }
  }
  throw httpError(409, 'This slot just filled up. Please pick another time.');
}

function cleanBookingInput(body) {
  const service   = String(body.service || '').trim().slice(0, 120);
  const userName  = String(body.userName || '').trim().slice(0, 80);
  const userPhone = String(body.userPhone || '').replace(/\D/g, '').slice(-10);
  const note      = body.note ? String(body.note).trim().slice(0, 300) : undefined;
  if (!service) throw httpError(400, 'Choose a treatment.');
  if (!userName) throw httpError(400, 'Enter your name.');
  if (userPhone.length !== 10) throw httpError(400, 'Enter a valid 10-digit mobile number.');
  return { service, userName, userPhone, note, date: String(body.date || ''), timeSlot: String(body.timeSlot || '') };
}

function sendError(res, err, label) {
  if (err.status) return res.status(err.status).json({ message: err.message });
  console.error(`${label} error:`, err);
  return res.status(500).json({ message: 'Server error.' });
}

function notifyOwner(partner, appt) {
  if (!partner.userId) return;
  Notif.salonAppointmentBooked(partner.userId, {
    appointmentId: appt._id.toString(),
    userName: appt.userName, service: appt.service, date: appt.date, timeSlot: appt.timeSlot,
  }).catch(() => {});
}

// GET /api/v1/salon-appointments/salons  — list approved partner salons
exports.listSalons = async (req, res) => {
  try {
    const { city } = req.query;
    const filter = { status: 'approved', enableBooking: true };
    if (city) filter.city = new RegExp(String(city).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    // Public list: only what a customer needs to find and book a salon. Never the
    // owner's phone, email, ID documents, bank details or review notes.
    const salons = await SalonPartner.find(filter).select(
      'salonName ownerName description address area city pincode lat lng services staff images '
      + 'openHours seatingCapacity yearsOld enableBooking listingType franchiseName rating createdAt',
    );
    res.json({ salons });
  } catch (err) {
    res.status(500).json({ message: 'Server error.' });
  }
};

// GET /api/v1/salon-appointments/slots/:partnerId?date=YYYY-MM-DD
// The salon's own hours for that day, with seats left in each slot.
exports.getSlots = async (req, res) => {
  try {
    const { date } = req.query;
    if (!isValidDate(date)) return res.status(400).json({ message: 'Choose a valid date.' });
    const partner = await bookableSalon(req.params.partnerId);
    const seats = seatsOf(partner);
    const { closed, times } = slotTimes(partner, date);

    const counts = await SalonAppointment.aggregate([
      { $match: { partnerId: partner._id, date, status: ACTIVE } },
      { $group: { _id: '$timeSlot', n: { $sum: 1 } } },
    ]);
    const taken = Object.fromEntries(counts.map((c) => [c._id, c.n]));

    const slots = times.map(({ time, past }) => {
      const left = Math.max(0, seats - (taken[time] || 0));
      return { time, seatsLeft: left, available: !past && left > 0, past };
    });
    res.json({ slots, seats, closed, openHours: partner.openHours });
  } catch (err) {
    sendError(res, err, 'getSlots');
  }
};

// POST /api/v1/salon-appointments  — book a slot (pay at the salon)
exports.book = async (req, res) => {
  try {
    const input = cleanBookingInput(req.body || {});
    const partner = await bookableSalon(req.body && req.body.partnerId);
    await assertSlotOpen(partner, input.date, input.timeSlot);
    const mine = await SalonAppointment.exists({
      partnerId: partner._id, userId: req.user._id, date: input.date, timeSlot: input.timeSlot, status: ACTIVE,
    });
    if (mine) throw httpError(409, 'You already have this slot booked.');
    const appt = await createOnFreeSeat(partner, { ...input, userId: req.user._id });
    notifyOwner(partner, appt);
    res.status(201).json({
      message: 'Appointment booked successfully!',
      appointment: { ...appt.toObject(), salonName: partner.salonName, address: partner.address, city: partner.city },
    });
  } catch (err) {
    sendError(res, err, 'Book slot');
  }
};

// GET /api/v1/salon-appointments/my  — user's appointments
exports.myAppointments = async (req, res) => {
  try {
    const appts = await SalonAppointment.find({ userId: req.user._id })
      .sort({ date: -1, timeSlot: -1 })
      .populate('partnerId', 'salonName address city phone');
    res.json({ appointments: appts });
  } catch (err) {
    res.status(500).json({ message: 'Server error.' });
  }
};

// GET /api/v1/salon-appointments/partner/:partnerId  — admin/partner view
exports.partnerAppointments = async (req, res) => {
  try {
    const { date } = req.query;
    const filter = { partnerId: req.params.partnerId };
    if (date) filter.date = date;
    const appts = await SalonAppointment.find(filter).sort({ date: 1, timeSlot: 1 });
    res.json({ appointments: appts });
  } catch (err) {
    res.status(500).json({ message: 'Server error.' });
  }
};

// PATCH /api/v1/salon-appointments/:id/cancel
exports.cancel = async (req, res) => {
  try {
    const appt = await SalonAppointment.findOneAndUpdate(
      { _id: req.params.id, userId: req.user._id, status: { $in: ['booked', 'confirmed'] } },
      { $set: { status: 'cancelled' }, $unset: { seat: 1 } },
      { new: true }
    );
    if (!appt) return res.status(404).json({ message: 'Appointment not found or cannot be cancelled.' });

    // Notify salon owner of cancellation (non-blocking)
    const partner = await SalonPartner.findById(appt.partnerId).select('userId').lean();
    if (partner?.userId) {
      Notif.salonAppointmentCancelled(partner.userId, {
        userName:  appt.userName,
        service:   appt.service,
        date:      appt.date,
        timeSlot:  appt.timeSlot,
      }).catch(() => {});
    }

    res.json({ message: 'Appointment cancelled.', appointment: appt });
  } catch (err) {
    res.status(500).json({ message: 'Server error.' });
  }
};

// GET /api/v1/salon-appointments/owner  — appointments for the logged-in salon owner
exports.ownerDashboard = async (req, res) => {
  try {
    const partner = await SalonPartner.findOne({ userId: req.user._id, status: 'approved' });
    if (!partner) return res.status(404).json({ message: 'No approved salon found for this account.' });

    const today = new Date().toISOString().slice(0, 10);
    const { filter = 'upcoming' } = req.query; // 'today' | 'upcoming' | 'all'

    let query = { partnerId: partner._id };
    if (filter === 'today')    query.date = today;
    if (filter === 'upcoming') query.date = { $gte: today };

    const appointments = await SalonAppointment.find(query)
      .sort({ date: 1, timeSlot: 1 })
      .limit(50);

    const totalAll   = await SalonAppointment.countDocuments({ partnerId: partner._id });
    const todayCount = await SalonAppointment.countDocuments({ partnerId: partner._id, date: today, status: { $ne: 'cancelled' } });
    const newCount   = await SalonAppointment.countDocuments({ partnerId: partner._id, ownerSeen: { $ne: true }, status: { $ne: 'cancelled' } });

    res.json({ appointments, salonId: partner._id, stats: { total: totalAll, today: todayCount, newBookings: newCount } });
  } catch (err) {
    console.error('ownerDashboard error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// PATCH /api/v1/salon-appointments/owner/:id/status — the salon owner confirms,
// completes or cancels one of their own bookings (Partner app).
const OWNER_MOVES = { booked: ['confirmed', 'cancelled'], confirmed: ['completed', 'cancelled'] };
exports.ownerSetStatus = async (req, res) => {
  try {
    const { status } = req.body || {};
    const partner = await SalonPartner.findOne({ userId: req.user._id, status: 'approved' });
    if (!partner) return res.status(404).json({ message: 'No approved salon found for this account.' });
    const appt = await SalonAppointment.findOne({ _id: req.params.id, partnerId: partner._id });
    if (!appt) return res.status(404).json({ message: 'Booking not found.' });
    if (!(OWNER_MOVES[appt.status] || []).includes(status)) {
      return res.status(409).json({ message: `This booking is ${appt.status} and cannot be marked ${status}.` });
    }
    // Paid bookings need a refund, which Macaw support handles.
    if (status === 'cancelled' && appt.paid) {
      return res.status(409).json({ message: 'This booking was paid online. Contact Macaw support to cancel it.' });
    }
    appt.status = status;
    appt.ownerSeen = true;
    if (status === 'cancelled') appt.seat = undefined; // frees the seat
    await appt.save();
    if (appt.userId) {
      Notif.salonAppointmentUpdated(appt.userId, {
        salonName: partner.salonName, service: appt.service, date: appt.date, timeSlot: appt.timeSlot, status,
      }).catch(() => {});
    }
    res.json({ message: `Booking ${status}.`, appointment: appt });
  } catch (err) {
    console.error('ownerSetStatus error:', err);
    res.status(500).json({ message: 'Server error.' });
  }
};

// PATCH /api/v1/salon-appointments/owner/mark-seen — mark all as seen by owner
exports.markOwnerSeen = async (req, res) => {
  try {
    const partner = await SalonPartner.findOne({ userId: req.user._id, status: 'approved' });
    if (!partner) return res.status(404).json({ message: 'No approved salon found.' });
    await SalonAppointment.updateMany({ partnerId: partner._id, ownerSeen: { $ne: true } }, { ownerSeen: true });
    res.json({ message: 'Marked as seen.' });
  } catch (err) {
    res.status(500).json({ message: 'Server error.' });
  }
};

// POST /api/v1/salon-appointments/create-order
// Razorpay order for the ₹1 token. Checks the slot first, so nobody pays for
// a slot that is already full; the amount is set here, never by the app.
exports.createOrder = async (req, res) => {
  try {
    const { partnerId, date, timeSlot } = req.body || {};
    const partner = await bookableSalon(partnerId);
    await assertSlotOpen(partner, String(date || ''), String(timeSlot || ''));
    const order = await getRazorpay().orders.create({
      amount: TOKEN_PAISE,
      currency: 'INR',
      receipt: `salon_${Date.now()}`,
      notes: { kind: 'salon_slot', partnerId: String(partner._id), date: String(date), timeSlot: String(timeSlot) },
    });
    // keyId is public; the secret never leaves the server.
    res.json({ orderId: order.id, amount: order.amount, currency: order.currency, keyId: process.env.RAZORPAY_KEY_ID });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    console.error('createOrder error:', err);
    res.status(500).json({ message: 'Could not start the payment. Please try again.' });
  }
};

// POST /api/v1/salon-appointments/verify-and-book
// Checks the payment with Razorpay, then books the slot it was made for.
exports.verifyAndBook = async (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
  try {
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ message: 'Payment details are missing.' });
    }
    const instance = getRazorpay();
    const expected = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
    const a = Buffer.from(expected); const b = Buffer.from(String(razorpay_signature));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(400).json({ message: 'Payment verification failed. Please contact support.' });
    }

    // The order says which salon, day and time was paid for, and how much.
    const order = await instance.orders.fetch(razorpay_order_id);
    const notes = order.notes || {};
    if (notes.kind !== 'salon_slot' || Number(order.amount) !== TOKEN_PAISE) {
      return res.status(400).json({ message: 'This payment is not for a salon booking.' });
    }
    const input = cleanBookingInput({ ...req.body, date: notes.date, timeSlot: notes.timeSlot });
    const partner = await SalonPartner.findOne({ _id: notes.partnerId, status: 'approved' });
    if (!partner) throw httpError(404, 'Salon not available for booking.');

    const existing = await SalonAppointment.findOne({ paymentId: razorpay_payment_id });
    if (existing) {
      return res.json({ message: 'Already booked.', appointment: { ...existing.toObject(), salonName: partner.salonName } });
    }

    let appt;
    try {
      appt = await createOnFreeSeat(partner, {
        ...input,
        userId: req.user?._id,
        paid: true,
        tokenAmount: TOKEN_PAISE / 100, // rupees
        paymentId: razorpay_payment_id,
        orderId: razorpay_order_id,
      });
    } catch (err) {
      if (err.status !== 409) throw err;
      // Paid, but the last seat went to someone else a moment earlier: refund.
      instance.payments.refund(razorpay_payment_id, { amount: TOKEN_PAISE, notes: { reason: 'salon slot full' } })
        .catch((e) => console.error('[salon] refund failed for', razorpay_payment_id, e && e.message));
      return res.status(409).json({ message: 'This slot filled up while you were paying. Your ₹1 will be refunded. Please pick another time.' });
    }

    notifyOwner(partner, appt);
    res.status(201).json({
      message: 'Appointment booked and payment verified!',
      appointment: { ...appt.toObject(), salonName: partner.salonName, address: partner.address, city: partner.city },
    });
  } catch (err) {
    sendError(res, err, 'verifyAndBook');
  }
};
