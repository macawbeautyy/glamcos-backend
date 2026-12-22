/**
 * Money between Macaw and service partners.
 *
 * Rules (agreed with the owner, 2026-12-16):
 * - Each service has its own Macaw share (Service.commissionPercent, admin
 *   only). The split is fixed on the booking when it is made.
 * - Customer paid online: Macaw holds the money; the partner's earning is
 *   added to their balance and becomes payable after the holding period.
 * - Customer pays after the service (cash or the partner's own QR): the
 *   partner keeps it, and Macaw's share is taken off their balance.
 * - A partner only gets a pay-after-service job if what they hold with Macaw
 *   (balance + deposit - shares already reserved) covers Macaw's share of it.
 *   The share is reserved when they accept, so it can't be withdrawn.
 * - Payouts never include held earnings, reserved cover or the minimum reserve.
 *
 * Partner-facing wording never mentions commission: partners see "your
 * earning" and "dues to Macaw" only.
 */
const mongoose = require('mongoose');
const Provider = require('../models/Provider');
const Booking = require('../models/Booking');
const Service = require('../models/Service');
const PlatformSetting = require('../models/PlatformSetting');
const PartnerLedgerEntry = require('../models/PartnerLedgerEntry');
const logger = require('../utils/logger');

const toPaise = (rupees) => Math.round(Number(rupees || 0) * 100);
const DAY = 864e5;

async function settings() {
  const doc = await PlatformSetting.findOne({ key: 'global' }).lean();
  const pm = doc?.partnerMoney || {};
  return {
    holdDays: pm.holdDays ?? 3,
    minimumReservePaise: pm.minimumReservePaise ?? 0,
    suggestedDepositPaise: pm.suggestedDepositPaise ?? 200000,
    minPayoutPaise: pm.minPayoutPaise ?? 10000,
    bankChangeCooldownHours: pm.bankChangeCooldownHours ?? 48,
    requireCompletionCode: pm.requireCompletionCode ?? false,
    unpaidOnlineCancelMinutes: pm.unpaidOnlineCancelMinutes ?? 30,
    partnerReleaseCutoffHours: pm.partnerReleaseCutoffHours ?? 2,
    cancellationFeePaise: pm.cancellationFeePaise ?? 1000,
    freeCancelMinutes: pm.freeCancelMinutes ?? 2,
  };
}

/**
 * Split a booking amount using each service's share.
 * items: [{ serviceId, unitPrice, quantity }]; amount: what the customer pays.
 */
async function computeSplit(items, amount) {
  const grossPaise = toPaise(amount);
  const ids = items.map((i) => i.serviceId).filter(Boolean);
  const services = await Service.find({ _id: { $in: ids } }).select('+commissionPercent').lean();
  const pct = new Map(services.map((s) => [String(s._id), Number(s.commissionPercent) || 0]));
  let listPaise = 0;
  let shareOfList = 0;
  for (const item of items) {
    const line = toPaise(item.unitPrice) * (Number(item.quantity) || 1);
    listPaise += line;
    shareOfList += (line * (pct.get(String(item.serviceId)) || 0)) / 100;
  }
  // A discount or rounding changes the amount: keep the share in proportion.
  const platformSharePaise = listPaise > 0
    ? Math.min(grossPaise, Math.round(shareOfList * (grossPaise / listPaise)))
    : 0;
  return { grossPaise, platformSharePaise, partnerEarningPaise: grossPaise - platformSharePaise };
}

/** Balance, deposit and reserved cover a partner has with Macaw. */
function position(provider) {
  const m = provider?.money || {};
  const balancePaise = m.balancePaise || 0;
  const depositPaise = m.depositPaise || 0;
  const reservedPaise = m.reservedPaise || 0;
  return { balancePaise, depositPaise, reservedPaise, coverPaise: balancePaise + depositPaise - reservedPaise };
}

/** Mongo filter: providers whose free cover is at least `sharePaise`. */
function coverFilter(sharePaise) {
  if (!sharePaise) return {};
  return {
    $expr: {
      $gte: [
        { $subtract: [
          { $add: [{ $ifNull: ['$money.balancePaise', 0] }, { $ifNull: ['$money.depositPaise', 0] }] },
          { $ifNull: ['$money.reservedPaise', 0] },
        ] },
        sharePaise,
      ],
    },
  };
}

/**
 * The part of Macaw's share a partner must be able to cover. An earlier
 * cancellation fee in the amount is left out: the partner collects it from the
 * customer, so a small balance must not stop them getting the job.
 */
const coverShare = (booking) => Math.max(0, (booking?.money?.platformSharePaise || 0) - (booking?.previousFeePaise || 0));

/** A booking may be settled in cash unless it is already paid online. */
const isCashPossible = (booking) => booking.paymentStatus !== 'paid';

/**
 * Hold Macaw's share of a pay-after-service job against the partner's cover.
 * Returns false when they don't have enough. Safe to call twice.
 */
async function reserveCover(providerId, bookingId) {
  const booking = await Booking.findById(bookingId).select('+money paymentStatus previousFeePaise').lean();
  if (!booking?.money) return true;
  const share = coverShare(booking);
  if (!share || !isCashPossible(booking)) return true;
  if (booking.money.reservedPaise) return true;
  const taken = await Provider.updateOne(
    { _id: providerId, ...coverFilter(share) },
    { $inc: { 'money.reservedPaise': share } },
  );
  if (!taken.modifiedCount) return false;
  const marked = await Booking.updateOne(
    { _id: bookingId, 'money.reservedPaise': { $in: [0, null] } },
    { $set: { 'money.reservedPaise': share } },
  );
  if (!marked.modifiedCount) {
    // Another request reserved first: give this one back.
    await Provider.updateOne({ _id: providerId }, { $inc: { 'money.reservedPaise': -share } });
  }
  return true;
}

/** Give back the cover held for a booking (cancelled, released or settled). */
async function releaseCover(bookingId, providerId) {
  const booking = await Booking.findOneAndUpdate(
    { _id: bookingId, 'money.reservedPaise': { $gt: 0 } },
    { $set: { 'money.reservedPaise': 0 } },
  ).select('+money provider').lean(); // returns the booking as it was before
  const amount = booking?.money?.reservedPaise || 0;
  const pid = providerId || booking?.provider;
  if (amount && pid) await Provider.updateOne({ _id: pid }, { $inc: { 'money.reservedPaise': -amount } });
  return amount;
}

/** Post one ledger row and move the matching total. Posting the same key twice does nothing. */
async function post(providerId, { type, amountPaise, key, booking = null, payout = null, availableAt = null, note = '', reference = '', createdBy = null }) {
  if (!amountPaise) return null;
  const bucket = PartnerLedgerEntry.DEPOSIT_TYPES.has(type) ? 'deposit' : 'balance';
  let entry;
  try {
    entry = await PartnerLedgerEntry.create({
      provider: providerId, type, amountPaise, bucket, key, booking, payout, availableAt, note, reference, createdBy,
    });
  } catch (err) {
    if (err.code === 11000) return null; // already posted
    throw err;
  }
  const field = bucket === 'deposit' ? 'money.depositPaise' : 'money.balancePaise';
  await Provider.updateOne({ _id: providerId }, { $inc: { [field]: amountPaise } });
  return entry;
}

/**
 * Settle a finished job. Online: credit the earning (held for holdDays).
 * Otherwise the partner was paid directly: take Macaw's share off their balance.
 */
async function settleCompletedBooking(bookingId) {
  const booking = await Booking.findById(bookingId).select('+money provider paymentStatus status').lean();
  if (!booking?.provider || booking.status !== 'completed' || !booking.money) return null;
  if (booking.money.settledAs) return booking.money.settledAs;
  const cfg = await settings();
  const online = booking.paymentStatus === 'paid';
  const claimed = await Booking.updateOne(
    { _id: bookingId, 'money.settledAs': null },
    { $set: { 'money.settledAs': online ? 'online' : 'cash', 'money.settledAt': new Date() } },
  );
  if (!claimed.modifiedCount) return null;
  if (online) {
    await post(booking.provider, {
      type: 'earning', amountPaise: booking.money.partnerEarningPaise, key: `earning:${bookingId}`,
      booking: bookingId, availableAt: new Date(Date.now() + cfg.holdDays * DAY),
    });
  } else {
    await post(booking.provider, {
      type: 'cash_dues', amountPaise: -booking.money.platformSharePaise, key: `cash_dues:${bookingId}`, booking: bookingId,
    });
  }
  await releaseCover(bookingId, booking.provider);
  return online ? 'online' : 'cash';
}

/**
 * The customer paid online after the job was settled as cash (e.g. by the
 * Macaw QR at the door): undo the dues and credit the earning instead.
 */
async function resettleAsOnline(bookingId) {
  const booking = await Booking.findById(bookingId).select('+money provider paymentStatus').lean();
  if (!booking?.provider || booking.money?.settledAs !== 'cash' || booking.paymentStatus !== 'paid') return false;
  const cfg = await settings();
  const flipped = await Booking.updateOne(
    { _id: bookingId, 'money.settledAs': 'cash', paymentStatus: 'paid' },
    { $set: { 'money.settledAs': 'online', 'money.settledAt': new Date() } },
  );
  if (!flipped.modifiedCount) return false;
  await post(booking.provider, {
    type: 'reversal', amountPaise: booking.money.platformSharePaise, key: `reversal:cash_dues:${bookingId}`,
    booking: bookingId, note: 'Customer paid online after the visit',
  });
  await post(booking.provider, {
    type: 'earning', amountPaise: booking.money.partnerEarningPaise, key: `earning:${bookingId}`,
    booking: bookingId, availableAt: new Date(Date.now() + cfg.holdDays * DAY),
  });
  return true;
}

/** The stored money split of one booking (hidden field), or null. */
async function moneyOf(bookingId) {
  const b = await Booking.findById(bookingId).select('+money').lean();
  return b?.money || null;
}

/** Earnings still inside the holding period. */
async function heldPaise(providerId, now = new Date()) {
  const [row] = await PartnerLedgerEntry.aggregate([
    { $match: { provider: new mongoose.Types.ObjectId(String(providerId)), type: 'earning', availableAt: { $gt: now } } },
    { $group: { _id: null, p: { $sum: '$amountPaise' } } },
  ]);
  return row?.p || 0;
}

/** What could be paid out right now. */
async function payablePaise(provider, cfg) {
  const c = cfg || await settings();
  const { balancePaise, reservedPaise } = position(provider);
  const held = await heldPaise(provider._id);
  return Math.max(0, balancePaise - held - reservedPaise - c.minimumReservePaise);
}

/** Partner-facing summary. No commission wording. */
async function summaryForPartner(provider) {
  const cfg = await settings();
  const pos = position(provider);
  const held = await heldPaise(provider._id);
  const payable = await payablePaise(provider, cfg);
  const rupees = (p) => Math.round(p) / 100;
  return {
    balance: rupees(pos.balancePaise),               // + Macaw owes you, - you owe Macaw
    duesToPay: rupees(Math.max(0, -pos.balancePaise)),
    onHold: rupees(held),
    nextPayout: rupees(payable),
    deposit: rupees(pos.depositPaise),
    cashJobLimit: rupees(Math.max(0, pos.coverPaise)), // room for pay-after-service jobs
    suggestedDeposit: rupees(cfg.suggestedDepositPaise),
    holdDays: cfg.holdDays,
  };
}

module.exports = {
  toPaise, settings, computeSplit, position, coverFilter, coverShare, isCashPossible,
  reserveCover, releaseCover, post, moneyOf, settleCompletedBooking, resettleAsOnline,
  heldPaise, payablePaise, summaryForPartner, logger,
};
