/**
 * When a home-visit booking can be cancelled, and whether it costs anything.
 *
 *   free   before the professional sets off. For an instant booking the trip
 *          starts at acceptance, so the first few minutes after it stay free.
 *   fee    once the professional is on the way or at the door. Whoever cancels
 *          pays the fee (Admin Panel > Settings, default ₹10).
 *   closed once the appointment has started: support handles it.
 *
 * Salon bookings have no trip, so cancelling them stays free until they start.
 */
const PlatformSetting = require('../models/PlatformSetting');
const Booking = require('../models/Booking');
const User = require('../models/User');

const DEFAULT_FEE_PAISE = 1000;
const DEFAULT_FREE_MINUTES = 2;

async function cancelSettings() {
  const doc = await PlatformSetting.findOne({ key: 'global' }).select('partnerMoney').lean();
  const pm = doc?.partnerMoney || {};
  return {
    feePaise: pm.cancellationFeePaise ?? DEFAULT_FEE_PAISE,
    freeMinutes: pm.freeCancelMinutes ?? DEFAULT_FREE_MINUTES,
  };
}

const norm = (s) => String(s || '').replace('_', '-');

/** 'free' | 'fee' | 'closed' | 'done' for a booking, at `now`. */
function stageOf(booking, cfg, now = Date.now()) {
  const status = norm(booking?.status);
  if (status === 'completed' || status === 'cancelled') return 'done';
  if (booking.serviceStartedAt) return 'closed';
  if (status === 'pending') return 'free';
  if (booking.serviceMode !== 'home') return status === 'in-progress' ? 'closed' : 'free';
  if (status === 'reached' || status === 'in-progress') return 'fee';
  if (status === 'confirmed' && booking.bookingType === 'instant') {
    const accepted = new Date(booking.acceptedAt || booking.updatedAt || now).getTime();
    return now - accepted <= cfg.freeMinutes * 60000 ? 'free' : 'fee';
  }
  return 'free';
}

/** What the person is told before they confirm. `who` is 'customer' or 'partner'. */
async function termsFor(booking, who, now = Date.now()) {
  const cfg = await cancelSettings();
  const stage = stageOf(booking, cfg, now);
  const fee = stage === 'fee' ? cfg.feePaise : 0;
  const terms = { canCancel: stage === 'free' || stage === 'fee', stage, feePaise: fee, feeRupees: fee / 100, freeUntil: null, message: '' };
  if (stage === 'free' && booking.bookingType === 'instant' && norm(booking.status) === 'confirmed' && booking.serviceMode === 'home') {
    terms.freeUntil = new Date(new Date(booking.acceptedAt || booking.updatedAt || now).getTime() + cfg.freeMinutes * 60000);
  }
  if (stage === 'closed') terms.message = 'The appointment has started. Please contact Macaw support to cancel.';
  else if (stage === 'done') terms.message = 'This booking is already finished.';
  else if (stage === 'fee') {
    terms.message = who === 'partner'
      ? `You are already on the way. Cancelling now costs ₹${fee / 100}, taken from your Macaw balance.`
      : `Your professional is already on the way. Cancelling now costs ₹${fee / 100}.`;
  } else terms.message = 'You can cancel for free.';
  return terms;
}

/**
 * Unpaid cancellation fees go on the customer's next booking. `agreedPaise` is
 * the amount their app showed them; anything else is left for another time, so
 * nobody pays a fee they did not see. Returns what was moved to the booking.
 */
async function claimDues(userId, agreedPaise) {
  const agreed = Number(agreedPaise) || 0;
  if (agreed <= 0) return 0;
  const taken = await User.updateOne({ _id: userId, cancellationDuesPaise: agreed }, { $set: { cancellationDuesPaise: 0 } });
  return taken.modifiedCount ? agreed : 0;
}

/** That next booking was cancelled before it was paid: the customer owes the fee again. */
async function restoreDues(bookingId) {
  const before = await Booking.findOneAndUpdate(
    { _id: bookingId, status: 'cancelled', previousFeePaise: { $gt: 0 }, previousFeeReturned: { $ne: true }, paymentStatus: 'pending' },
    { $set: { previousFeeReturned: true } },
  ).select('user previousFeePaise').lean();
  if (!before) return 0;
  await User.updateOne({ _id: before.user }, { $inc: { cancellationDuesPaise: before.previousFeePaise } });
  return before.previousFeePaise;
}

/** What goes back to a customer who paid: not the fees they owed. */
const refundPaise = (booking, feePaise = 0) =>
  Math.max(0, Math.round(Number(booking.amount || 0) * 100) - (booking.previousFeePaise || 0) - feePaise);

module.exports = { claimDues, restoreDues, refundPaise, cancelSettings, stageOf, termsFor, DEFAULT_FEE_PAISE, DEFAULT_FREE_MINUTES };
