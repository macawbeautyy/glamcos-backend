/**
 * What happens when a service booking is paid online, and what happens to
 * online bookings that are never paid.
 *
 * - A booking made with "Pay now" is held back from partners until paid
 *   (awaitingPayment). Paying sends it to partners.
 * - Paying at the door after the visit (Macaw QR) turns a cash settlement
 *   into an online one (partnerMoney.resettleAsOnline).
 * - Unpaid "Pay now" bookings are cancelled after a while, but only after
 *   asking Razorpay whether a payment did go through (the app may have closed
 *   before it could confirm).
 */
const Booking = require('../models/Booking');
const Provider = require('../models/Provider');
const { dispatchBooking } = require('./bookingDispatch');
const { releaseProviderTime } = require('./bookingReservations');
const partnerMoney = require('./partnerMoney');
const bookingCancel = require('./bookingCancel');
const { Notif } = require('./notifications');
const logger = require('../utils/logger');

function serviceName(booking) {
  if (booking.services?.length) return booking.services.map((i) => i.service?.name).filter(Boolean).join(', ') || 'a treatment';
  return booking.service?.name || 'a treatment';
}

/** Send a booking to partners: newly paid, or dropped by the professional who had it. */
async function sendToPartners(bookingId) {
  const booking = await Booking.findById(bookingId)
    .select('+userLocation +notifiedProviders +declinedBy +money')
    .populate('user', 'firstName')
    .populate('service', 'name tags')
    .populate('services.service', 'name tags')
    .lean();
  if (!booking || booking.status !== 'pending') return;
  const coordinates = booking.userLocation?.coordinates || [];
  const payload = {
    bookingId: String(booking._id),
    serviceName: serviceName(booking),
    userFirstName: booking.user?.firstName || 'Customer',
    date: booking.date,
    time: booking.time,
    bookingType: booking.bookingType,
    userLat: coordinates[1] ?? null,
    userLng: coordinates[0] ?? null,
  };
  if (booking.provider) {
    const provider = await Provider.findById(booking.provider).select('user').lean();
    if (provider) await Notif.newBookingRequest(provider.user, payload).catch(() => {});
    return;
  }
  if (booking.serviceMode === 'home' && coordinates.length === 2) {
    await dispatchBooking(booking, payload, {
      cashSharePaise: booking.paymentStatus === 'paid' ? 0 : partnerMoney.coverShare(booking),
    });
    return;
  }
  const providers = await Provider.find({ isOnline: true, isAvailable: true, status: 'active' }).select('user').lean();
  await Promise.allSettled(providers.map((p) => Notif.newBookingRequest(p.user, payload)));
}

/** Record a verified online payment. Safe to call more than once. */
async function markBookingPaid(booking, { paymentId, signature = null }) {
  const updated = await Booking.findOneAndUpdate(
    { _id: booking._id, paymentStatus: { $ne: 'paid' } },
    {
      $set: {
        paymentStatus: 'paid',
        paymentMode: 'pay_online',
        razorpayPaymentId: paymentId,
        ...(signature ? { razorpaySignature: signature } : {}),
        awaitingPayment: false,
      },
    },
    { new: true },
  );
  if (!updated) return Booking.findById(booking._id); // already recorded

  if (updated.status === 'cancelled') {
    // Paid for a booking that had already been cancelled: refund it.
    await Booking.updateOne({ _id: updated._id }, { $set: { refundStatus: 'pending' } });
    logger.warn(`[Payments] Booking ${updated._id} was paid after it was cancelled; refund marked pending`);
  } else if (updated.status === 'completed') {
    await partnerMoney.resettleAsOnline(updated._id);
  } else {
    // Paid before the visit: no cash cover needed any more.
    await partnerMoney.releaseCover(updated._id, updated.provider);
    if (booking.awaitingPayment) await sendToPartners(updated._id).catch((e) => logger.warn(`[Payments] dispatch after payment failed: ${e.message}`));
  }

  Notif.paymentSuccess(updated.user, { bookingId: updated._id, amount: updated.amount, serviceName: 'your booking' }).catch(() => {});
  return updated;
}

/** Ask Razorpay whether an order has a captured or authorised payment. */
async function findRazorpayPayment(client, orderId) {
  if (!orderId) return null;          // checkout never opened
  if (!client) return undefined;       // can't check: don't cancel on a guess
  try {
    const res = await client.orders.fetchPayments(orderId);
    return (res?.items || []).find((p) => ['captured', 'authorized'].includes(p.status)) || null;
  } catch (err) {
    logger.warn(`[Payments] Could not check Razorpay order ${orderId}: ${err.message}`);
    return undefined; // unknown: don't cancel on a guess
  }
}

/** Cancel "Pay now" bookings that were never paid. Runs every minute. */
async function expireUnpaidOnlineBookings({ getClient } = {}) {
  const cfg = await partnerMoney.settings();
  const cutoff = new Date(Date.now() - cfg.unpaidOnlineCancelMinutes * 60e3);
  const due = await Booking.find({ awaitingPayment: true, status: 'pending', createdAt: { $lte: cutoff } }).limit(50);
  let client = null;
  try { client = getClient ? getClient() : null; } catch (_) { client = null; }
  let cancelled = 0;
  for (const booking of due) {
    const payment = await findRazorpayPayment(client, booking.razorpayOrderId);
    if (payment === undefined) continue;
    if (payment) { await markBookingPaid(booking, { paymentId: payment.id }); continue; }
    const res = await Booking.updateOne(
      { _id: booking._id, awaitingPayment: true, status: 'pending', paymentStatus: { $ne: 'paid' } },
      { $set: { status: 'cancelled', cancelledBy: 'system', cancelReason: 'Payment was not completed', awaitingPayment: false } },
    );
    if (!res.modifiedCount) continue;
    cancelled += 1;
    await bookingCancel.restoreDues(booking._id);
    if (booking.provider) await releaseProviderTime(booking.provider, booking.date, booking._id).catch(() => {});
    Notif.bookingCancelled(booking.user, { bookingId: booking._id, serviceName: 'your booking', reason: 'Payment was not completed' }).catch(() => {});
  }
  return cancelled;
}

module.exports = { markBookingPaid, expireUnpaidOnlineBookings, sendToPartners, findRazorpayPayment };
