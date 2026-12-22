/**
 * Partner money: the partner's own view (Partner App) and finance's view
 * (Admin Panel). Rules live in services/partnerMoney.js.
 *
 * Partner wording never mentions commission: "your earning", "dues to Macaw",
 * "security deposit", "payout".
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const Provider = require('../models/Provider');
const PartnerLedgerEntry = require('../models/PartnerLedgerEntry');
const PartnerPayout = require('../models/PartnerPayout');
const PlatformSetting = require('../models/PlatformSetting');
const Booking = require('../models/Booking');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');
const money = require('../services/partnerMoney');

const rupees = (p) => Math.round(Number(p || 0)) / 100;
const isId = (id) => mongoose.Types.ObjectId.isValid(String(id || ''));
const MAX_PAYMENT_PAISE = 5000000; // ₹50,000 per payment from the Partner App

const PARTNER_LABEL = {
  earning: 'Earning from a booking',
  cash_dues: 'Dues on a pay-after-visit booking',
  payout: 'Paid to your bank',
  payout_cancel: 'Payout cancelled',
  dues_payment: 'You paid Macaw',
  deposit: 'Security deposit added',
  deposit_refund: 'Security deposit returned',
  adjustment: 'Adjustment',
  reversal: 'Correction',
};

async function myProvider(req) {
  const provider = await Provider.findOne({ user: req.user._id });
  if (!provider) throw ApiError.notFound('Partner profile not found');
  return provider;
}

function presentEntry(e, { forPartner }) {
  return {
    id: String(e._id),
    type: e.type,
    label: forPartner ? PARTNER_LABEL[e.type] || 'Update' : e.type,
    amount: rupees(e.amountPaise),
    bucket: e.bucket,
    booking: e.booking ? String(e.booking._id || e.booking) : null,
    bookingRef: e.booking?.date ? `${e.booking.date} ${e.booking.time || ''}`.trim() : null,
    availableAt: e.availableAt,
    note: e.note || '',
    reference: e.reference || '',
    createdAt: e.createdAt,
  };
}

/* ── Partner App ─────────────────────────────────────────────────────────── */

const getMyMoney = asyncHandler(async (req, res) => {
  const provider = await myProvider(req);
  const [summary, entries, payouts] = await Promise.all([
    money.summaryForPartner(provider),
    PartnerLedgerEntry.find({ provider: provider._id }).sort({ createdAt: -1 }).limit(100)
      .populate('booking', 'date time').lean(),
    PartnerPayout.find({ provider: provider._id }).sort({ createdAt: -1 }).limit(20).lean(),
  ]);
  return ApiResponse.success(res, {
    data: {
      summary,
      entries: entries.map((e) => presentEntry(e, { forPartner: true })),
      payouts: payouts.map((p) => ({
        id: String(p._id), amount: rupees(p.amountPaise),
        status: p.status === 'pending_approval' || p.status === 'approved' ? 'processing' : p.status,
        paidAt: p.paidAt, reference: p.status === 'paid' ? p.reference : '', createdAt: p.createdAt,
      })),
    },
  });
});

/** Razorpay order for paying dues or adding a deposit from the Partner App. */
const createPaymentOrder = asyncHandler(async (req, res) => {
  const provider = await myProvider(req);
  const purpose = req.body.purpose === 'deposit' ? 'deposit' : 'dues';
  const { balancePaise } = money.position(provider);
  let amountPaise = Math.round(Number(req.body.amount) * 100);
  if (purpose === 'dues') {
    const due = Math.max(0, -balancePaise);
    if (!due) throw ApiError.badRequest('You have no dues to pay.');
    if (!Number.isFinite(amountPaise) || amountPaise <= 0) amountPaise = due;
    amountPaise = Math.min(amountPaise, due);
  }
  if (!Number.isFinite(amountPaise) || amountPaise < 100) throw ApiError.badRequest('Enter an amount of at least ₹1.');
  if (amountPaise > MAX_PAYMENT_PAISE) throw ApiError.badRequest('You can pay up to ₹50,000 at a time.');

  const { getRazorpayClient } = require('./paymentController');
  const order = await getRazorpayClient().orders.create({
    amount: amountPaise,
    currency: 'INR',
    receipt: `partner_${purpose}_${String(provider._id).slice(-8)}_${Date.now()}`.slice(0, 40),
    notes: { providerId: String(provider._id), purpose },
  });
  return ApiResponse.success(res, {
    data: { razorpayOrderId: order.id, amount: order.amount, currency: order.currency, keyId: process.env.RAZORPAY_KEY_ID, purpose },
  });
});

/**
 * Pay dues or add a deposit with a Razorpay payment link, opened in the
 * browser (the Partner App has no Razorpay SDK). The server checks the link
 * with Razorpay afterwards, so nothing the phone says is trusted.
 */
const createPaymentLink = asyncHandler(async (req, res) => {
  const provider = await myProvider(req);
  const purpose = req.body.purpose === 'deposit' ? 'deposit' : 'dues';
  const { balancePaise } = money.position(provider);
  let amountPaise = Math.round(Number(req.body.amount) * 100);
  if (purpose === 'dues') {
    const due = Math.max(0, -balancePaise);
    if (!due) throw ApiError.badRequest('You have no dues to pay.');
    if (!Number.isFinite(amountPaise) || amountPaise <= 0) amountPaise = due;
    amountPaise = Math.min(amountPaise, due);
  }
  if (!Number.isFinite(amountPaise) || amountPaise < 100) throw ApiError.badRequest('Enter an amount of at least ₹1.');
  if (amountPaise > MAX_PAYMENT_PAISE) throw ApiError.badRequest('You can pay up to ₹50,000 at a time.');
  const { getRazorpayClient } = require('./paymentController');
  const link = await getRazorpayClient().paymentLink.create({
    amount: amountPaise,
    currency: 'INR',
    description: purpose === 'deposit' ? 'Macaw partner security deposit' : 'Macaw partner dues',
    reference_id: `p${String(provider._id).slice(-10)}${Date.now().toString(36)}`.slice(0, 40),
    expire_by: Math.floor(Date.now() / 1000) + 24 * 3600,
    notes: { providerId: String(provider._id), purpose },
    reminder_enable: false,
  });
  return ApiResponse.success(res, { data: { linkId: link.id, url: link.short_url, amount: amountPaise / 100, purpose } });
});

/** Ask Razorpay whether a payment link was paid, and record it once. */
const checkPaymentLink = asyncHandler(async (req, res) => {
  const provider = await myProvider(req);
  const linkId = String(req.body.linkId || '');
  if (!/^plink_[A-Za-z0-9]+$/.test(linkId)) throw ApiError.badRequest('Unknown payment.');
  const { getRazorpayClient } = require('./paymentController');
  const link = await getRazorpayClient().paymentLink.fetch(linkId);
  if (link?.notes?.providerId !== String(provider._id)) throw ApiError.forbidden('This payment belongs to another account.');
  let recorded = false;
  if (link.status === 'paid' && Number(link.amount_paid) > 0) {
    const type = link.notes.purpose === 'deposit' ? 'deposit' : 'dues_payment';
    const entry = await money.post(provider._id, {
      type, amountPaise: Number(link.amount_paid), key: `rzplink:${linkId}`, reference: linkId,
      note: type === 'deposit' ? 'Security deposit' : 'Dues paid from the Partner App',
    });
    recorded = Boolean(entry);
  }
  const fresh = await Provider.findById(provider._id);
  return ApiResponse.success(res, {
    data: { paid: link.status === 'paid', recorded, summary: await money.summaryForPartner(fresh) },
    message: link.status === 'paid' ? 'Payment received. Thank you!' : 'Payment not completed yet.',
  });
});

/** Confirm a Partner App payment. The order itself (fetched from Razorpay) says what it was for. */
const verifyPayment = asyncHandler(async (req, res) => {
  const provider = await myProvider(req);
  const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;
  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) throw ApiError.badRequest('Payment details are missing.');
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret) throw ApiError.internal('Payments are not configured.');
  const expected = crypto.createHmac('sha256', secret).update(`${razorpayOrderId}|${razorpayPaymentId}`).digest('hex');
  const given = Buffer.from(String(razorpaySignature), 'hex');
  const want = Buffer.from(expected, 'hex');
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) throw ApiError.badRequest('Payment could not be verified.');

  const { getRazorpayClient } = require('./paymentController');
  const order = await getRazorpayClient().orders.fetch(razorpayOrderId);
  if (order?.notes?.providerId !== String(provider._id)) throw ApiError.forbidden('This payment belongs to another account.');
  const purpose = order.notes.purpose === 'deposit' ? 'deposit' : 'dues_payment';
  await money.post(provider._id, {
    type: purpose, amountPaise: Number(order.amount), key: `rzp:${razorpayPaymentId}`,
    reference: razorpayPaymentId, note: purpose === 'deposit' ? 'Security deposit' : 'Dues paid from the Partner App',
  });
  const fresh = await Provider.findById(provider._id);
  return ApiResponse.success(res, { data: await money.summaryForPartner(fresh), message: 'Payment received. Thank you!' });
});

/* ── Admin Panel: finance ─────────────────────────────────────────────────── */

const listBalances = asyncHandler(async (req, res) => {
  const cfg = await money.settings();
  const filter = {};
  if (req.query.search) filter.displayName = new RegExp(String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 60), 'i');
  if (req.query.view === 'dues') filter['money.balancePaise'] = { $lt: 0 };
  if (req.query.view === 'owed') filter['money.balancePaise'] = { $gt: 0 };
  const providers = await Provider.find(filter).select('displayName city status money bankDetails.verified bankDetailsChangedAt')
    .sort({ 'money.balancePaise': 1 }).limit(300).lean();
  const now = new Date();
  const held = await PartnerLedgerEntry.aggregate([
    { $match: { provider: { $in: providers.map((p) => p._id) }, type: 'earning', availableAt: { $gt: now } } },
    { $group: { _id: '$provider', p: { $sum: '$amountPaise' } } },
  ]);
  const heldBy = new Map(held.map((h) => [String(h._id), h.p]));
  const rows = providers.map((p) => {
    const pos = money.position(p);
    const h = heldBy.get(String(p._id)) || 0;
    return {
      id: String(p._id), name: p.displayName || 'Unnamed', city: p.city || '', status: p.status,
      balance: rupees(pos.balancePaise), deposit: rupees(pos.depositPaise), reserved: rupees(pos.reservedPaise),
      onHold: rupees(h), payable: rupees(Math.max(0, pos.balancePaise - h - pos.reservedPaise - cfg.minimumReservePaise)),
      bankVerified: Boolean(p.bankDetails?.verified), bankChangedAt: p.bankDetailsChangedAt,
    };
  });
  const totals = rows.reduce((t, r) => ({
    owedToPartners: t.owedToPartners + Math.max(0, r.balance),
    duesFromPartners: t.duesFromPartners + Math.max(0, -r.balance),
    deposits: t.deposits + r.deposit,
  }), { owedToPartners: 0, duesFromPartners: 0, deposits: 0 });
  const refundsPending = await Booking.countDocuments({ refundStatus: 'pending' });
  return ApiResponse.success(res, { data: { rows, totals, refundsPending, settings: cfg } });
});

const partnerLedger = asyncHandler(async (req, res) => {
  if (!isId(req.params.id)) throw ApiError.notFound('Partner not found');
  const provider = await Provider.findById(req.params.id).select('displayName money city').lean();
  if (!provider) throw ApiError.notFound('Partner not found');
  const entries = await PartnerLedgerEntry.find({ provider: provider._id }).sort({ createdAt: -1 }).limit(300)
    .populate('booking', 'date time amount').populate('createdBy', 'firstName lastName').lean();
  return ApiResponse.success(res, {
    data: {
      partner: { id: String(provider._id), name: provider.displayName, city: provider.city, ...Object.fromEntries(Object.entries(money.position(provider)).map(([k, v]) => [k.replace('Paise', ''), rupees(v)])) },
      entries: entries.map((e) => ({ ...presentEntry(e, { forPartner: false }), by: e.createdBy ? [e.createdBy.firstName, e.createdBy.lastName].filter(Boolean).join(' ') : '' })),
    },
  });
});

/** Finance correction, always with a reason. Positive = Macaw owes the partner more. */
const addAdjustment = asyncHandler(async (req, res) => {
  if (!isId(req.params.id)) throw ApiError.notFound('Partner not found');
  const provider = await Provider.findById(req.params.id).select('_id');
  if (!provider) throw ApiError.notFound('Partner not found');
  const amountPaise = Math.round(Number(req.body.amount) * 100);
  const note = String(req.body.note || '').trim();
  const bucket = req.body.bucket === 'deposit' ? 'deposit' : 'balance';
  if (!Number.isFinite(amountPaise) || !amountPaise) throw ApiError.badRequest('Enter a non-zero amount.');
  if (Math.abs(amountPaise) > 10000000) throw ApiError.badRequest('Adjustments are limited to ₹1,00,000.');
  if (note.length < 5) throw ApiError.badRequest('Write the reason for this adjustment.');
  const type = bucket === 'deposit' ? (amountPaise > 0 ? 'deposit' : 'deposit_refund') : 'adjustment';
  const entry = await money.post(provider._id, {
    type, amountPaise, key: `adj:${crypto.randomUUID()}`, note: note.slice(0, 300),
    reference: String(req.body.reference || '').slice(0, 80), createdBy: req.user._id,
  });
  return ApiResponse.created(res, { data: presentEntry(entry, { forPartner: false }) });
});

const listPayouts = asyncHandler(async (req, res) => {
  const filter = {};
  if (['pending_approval', 'approved', 'paid', 'cancelled'].includes(req.query.status)) filter.status = req.query.status;
  const payouts = await PartnerPayout.find(filter).sort({ createdAt: -1 }).limit(300)
    .populate('provider', 'displayName city')
    .populate('createdBy approvedBy paidBy', 'firstName lastName').lean();
  const name = (u) => (u ? [u.firstName, u.lastName].filter((x) => x && x !== '-').join(' ') : '');
  return ApiResponse.success(res, {
    data: payouts.map((p) => ({
      id: String(p._id), partner: p.provider?.displayName || '', partnerId: String(p.provider?._id || ''), city: p.provider?.city || '',
      amount: rupees(p.amountPaise), status: p.status, bank: p.bank, reference: p.reference,
      createdBy: name(p.createdBy), approvedBy: name(p.approvedBy), paidBy: name(p.paidBy),
      createdById: String(p.createdBy?._id || ''), approvedById: String(p.approvedBy?._id || ''),
      createdAt: p.createdAt, approvedAt: p.approvedAt, paidAt: p.paidAt, cancelReason: p.cancelReason,
    })),
  });
});

/** Create payouts for every partner with money payable. Takes it off their balance at once. */
const generatePayouts = asyncHandler(async (req, res) => {
  const cfg = await money.settings();
  const cooldownMs = cfg.bankChangeCooldownHours * 3600e3;
  const providers = await Provider.find({ 'money.balancePaise': { $gt: 0 }, status: { $in: ['active', 'approved', 'suspended'] } })
    .select('displayName money bankDetails bankDetailsChangedAt');
  const created = [];
  const skipped = [];
  for (const p of providers) {
    const open = await PartnerPayout.exists({ provider: p._id, status: { $in: ['pending_approval', 'approved'] } });
    if (open) { skipped.push({ name: p.displayName, reason: 'A payout is already waiting' }); continue; }
    if (!p.bankDetails?.accountNumber || !p.bankDetails?.verified) { skipped.push({ name: p.displayName, reason: 'Bank account not verified' }); continue; }
    if (p.bankDetailsChangedAt && Date.now() - p.bankDetailsChangedAt.getTime() < cooldownMs) {
      skipped.push({ name: p.displayName, reason: 'Bank account changed recently' }); continue;
    }
    const amountPaise = await money.payablePaise(p, cfg);
    if (amountPaise < cfg.minPayoutPaise) continue;
    const payout = await PartnerPayout.create({
      provider: p._id, amountPaise, createdBy: req.user._id,
      bank: {
        accountHolderName: p.bankDetails.accountHolderName, bankName: p.bankDetails.bankName,
        accountNumberLast4: String(p.bankDetails.accountNumber).slice(-4), ifscCode: p.bankDetails.ifscCode,
      },
    });
    await money.post(p._id, { type: 'payout', amountPaise: -amountPaise, key: `payout:${payout._id}`, payout: payout._id, createdBy: req.user._id });
    created.push({ id: String(payout._id), name: p.displayName, amount: rupees(amountPaise) });
  }
  return ApiResponse.created(res, { data: { created, skipped } });
});

const approvePayout = asyncHandler(async (req, res) => {
  const payout = await PartnerPayout.findById(req.params.id);
  if (!payout) throw ApiError.notFound('Payout not found');
  if (payout.status !== 'pending_approval') throw ApiError.conflict('This payout is not waiting for approval.');
  if (String(payout.createdBy) === String(req.user._id)) throw ApiError.forbidden('Someone other than the person who created this payout must approve it.');
  payout.status = 'approved';
  payout.approvedBy = req.user._id;
  payout.approvedAt = new Date();
  await payout.save();
  return ApiResponse.success(res, { data: { id: String(payout._id), status: payout.status } });
});

const markPayoutPaid = asyncHandler(async (req, res) => {
  const reference = String(req.body.reference || '').trim();
  if (reference.length < 4) throw ApiError.badRequest('Enter the bank transfer reference (UTR).');
  const payout = await PartnerPayout.findById(req.params.id);
  if (!payout) throw ApiError.notFound('Payout not found');
  if (payout.status !== 'approved') throw ApiError.conflict('Only approved payouts can be marked paid.');
  if (String(payout.approvedBy) === String(req.user._id)) throw ApiError.forbidden('The person who approved this payout cannot also mark it paid.');
  payout.status = 'paid';
  payout.paidBy = req.user._id;
  payout.paidAt = new Date();
  payout.reference = reference.slice(0, 80);
  await payout.save();
  return ApiResponse.success(res, { data: { id: String(payout._id), status: payout.status } });
});

const cancelPayout = asyncHandler(async (req, res) => {
  const reason = String(req.body.reason || '').trim();
  if (reason.length < 3) throw ApiError.badRequest('Say why the payout is cancelled.');
  const payout = await PartnerPayout.findOneAndUpdate(
    { _id: req.params.id, status: { $in: ['pending_approval', 'approved'] } },
    { $set: { status: 'cancelled', cancelledBy: req.user._id, cancelReason: reason.slice(0, 300) } },
    { new: true },
  );
  if (!payout) throw ApiError.conflict('Only payouts that are not paid yet can be cancelled.');
  await money.post(payout.provider, { type: 'payout_cancel', amountPaise: payout.amountPaise, key: `payout_cancel:${payout._id}`, payout: payout._id, note: reason.slice(0, 300), createdBy: req.user._id });
  return ApiResponse.success(res, { data: { id: String(payout._id), status: payout.status } });
});

const listRefunds = asyncHandler(async (req, res) => {
  const status = req.query.status === 'refunded' ? 'refunded' : 'pending';
  const bookings = await Booking.find({ refundStatus: status }).sort({ updatedAt: -1 }).limit(200)
    .populate('user', 'firstName lastName').populate('service', 'name').lean();
  return ApiResponse.success(res, {
    data: bookings.map((b) => ({
      id: String(b._id), customer: [b.user?.firstName, b.user?.lastName].filter(Boolean).join(' '),
      service: b.service?.name || '', amount: b.refundAmountPaise != null ? b.refundAmountPaise / 100 : b.amount, date: b.date, cancelReason: b.cancelReason || '',
      razorpayPaymentId: b.razorpayPaymentId || '', status: b.refundStatus, updatedAt: b.updatedAt,
    })),
  });
});

/** Finance records a refund made in the Razorpay dashboard. */
const markRefunded = asyncHandler(async (req, res) => {
  const reference = String(req.body.reference || '').trim();
  if (reference.length < 4) throw ApiError.badRequest('Enter the Razorpay refund id.');
  const booking = await Booking.findOneAndUpdate(
    { _id: req.params.id, refundStatus: 'pending' },
    { $set: { refundStatus: 'refunded', paymentStatus: 'refunded', refundReference: reference.slice(0, 80) } },
    { new: true },
  );
  if (!booking) throw ApiError.conflict('This booking has no refund waiting.');
  return ApiResponse.success(res, { data: { id: String(booking._id), status: 'refunded', reference } });
});

const getMoneySettings = asyncHandler(async (req, res) => ApiResponse.success(res, { data: await money.settings() }));

const updateMoneySettings = asyncHandler(async (req, res) => {
  const b = req.body || {};
  const num = (v, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw ApiError.badRequest('A setting is out of range.');
    return n;
  };
  const set = {};
  if (b.holdDays !== undefined) set['partnerMoney.holdDays'] = Math.round(num(b.holdDays, 0, 30));
  if (b.minimumReserve !== undefined) set['partnerMoney.minimumReservePaise'] = Math.round(num(b.minimumReserve, 0, 100000) * 100);
  if (b.suggestedDeposit !== undefined) set['partnerMoney.suggestedDepositPaise'] = Math.round(num(b.suggestedDeposit, 0, 100000) * 100);
  if (b.minPayout !== undefined) set['partnerMoney.minPayoutPaise'] = Math.round(num(b.minPayout, 0, 100000) * 100);
  if (b.bankChangeCooldownHours !== undefined) set['partnerMoney.bankChangeCooldownHours'] = Math.round(num(b.bankChangeCooldownHours, 0, 720));
  if (b.unpaidOnlineCancelMinutes !== undefined) set['partnerMoney.unpaidOnlineCancelMinutes'] = Math.round(num(b.unpaidOnlineCancelMinutes, 5, 1440));
  if (b.partnerReleaseCutoffHours !== undefined) set['partnerMoney.partnerReleaseCutoffHours'] = Math.round(num(b.partnerReleaseCutoffHours, 0, 48));
  if (b.cancellationFee !== undefined) set['partnerMoney.cancellationFeePaise'] = Math.round(num(b.cancellationFee, 0, 1000) * 100);
  if (b.freeCancelMinutes !== undefined) set['partnerMoney.freeCancelMinutes'] = Math.round(num(b.freeCancelMinutes, 0, 60));
  if (b.requireCompletionCode !== undefined) set['partnerMoney.requireCompletionCode'] = Boolean(b.requireCompletionCode);
  if (!Object.keys(set).length) throw ApiError.badRequest('Nothing to change.');
  await PlatformSetting.updateOne({ key: 'global' }, { $set: { ...set, updatedBy: req.user._id } }, { upsert: true });
  return ApiResponse.success(res, { data: await money.settings() });
});

module.exports = {
  getMyMoney, createPaymentOrder, verifyPayment, createPaymentLink, checkPaymentLink,
  listBalances, partnerLedger, addAdjustment, listPayouts, generatePayouts, approvePayout, markPayoutPaid, cancelPayout,
  listRefunds, markRefunded, getMoneySettings, updateMoneySettings,
};
