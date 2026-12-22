/**
 * Business overview for the Admin Panel dashboard.
 *
 * Every figure is counted in the database for the chosen period and comes
 * with a plain-language definition (returned as `definitions`). Money is
 * summed in paise (integers) and returned in rupees with 2 decimals.
 * Gross value, money collected, refunds and payouts are kept apart; nothing
 * here adds them into a single "revenue" number.
 *
 * Money figures need finance.view or reports.view; without either, only
 * counts are returned.
 */
const User = require('../models/User');
const Booking = require('../models/Booking');
const Order = require('../models/Order');
const Provider = require('../models/Provider');
const SalonPartner = require('../models/SalonPartner');
const PayoutRequest = require('../models/PayoutRequest');
const ApiError = require('../utils/ApiError');
const ApiResponse = require('../utils/ApiResponse');
const asyncHandler = require('../utils/asyncHandler');
const { hasPermission } = require('../config/adminPermissions');

const IST_OFFSET_MS = 330 * 60 * 1000;
const MAX_DAYS = 366;

const paise = (field) => ({ $round: [{ $multiply: [{ $ifNull: [field, 0] }, 100] }, 0] });
const rupees = (p) => Math.round(Number(p || 0)) / 100;

/** Start of the IST calendar day that contains `date`, as a UTC Date. */
function istDayStart(date) {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  shifted.setUTCHours(0, 0, 0, 0);
  return new Date(shifted.getTime() - IST_OFFSET_MS);
}
const istDateString = (date) => new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

function parseRange(query) {
  const now = new Date();
  let to = query.to ? new Date(query.to) : now;
  let from = query.from ? new Date(query.from) : new Date(istDayStart(now).getTime() - 29 * 864e5);
  if (Number.isNaN(+from) || Number.isNaN(+to)) throw ApiError.badRequest('Dates must be valid ISO dates.');
  if (from > to) [from, to] = [to, from];
  if ((to - from) / 864e5 > MAX_DAYS) throw ApiError.badRequest(`Choose a period of at most ${MAX_DAYS} days.`);
  return { from, to };
}

const sumBy = (rows, key) => Object.fromEntries(rows.map((r) => [r._id ?? 'unknown', r[key]]));

const getOverview = asyncHandler(async (req, res) => {
  const { from, to } = parseRange(req.query);
  const inRange = { $gte: from, $lte: to };
  const showMoney = hasPermission(req.user, 'finance.view') || hasPermission(req.user, 'reports.view');
  const todayStr = istDateString(new Date());
  const notDeleted = { isDeleted: { $ne: true } };
  // Online orders whose payment was cancelled or failed never became orders.
  const realOrder = { $nor: [{ status: 'cancelled', 'payment.status': 'failed' }] };

  const [
    customersTotal, customersNew, customersActive,
    partnersByStatus, salonsByStatus,
    bookingAgg, bookingsToday, ordersAgg, orderCollected, orderRefunds, payoutAgg, payoutPaid,
    trendBookings, trendOrders, trendCustomers, bookingEarned, topProducts, topServices,
  ] = await Promise.all([
    User.countDocuments({ role: 'user', ...notDeleted }),
    User.countDocuments({ role: 'user', ...notDeleted, createdAt: inRange }),
    User.countDocuments({ role: 'user', ...notDeleted, lastLogin: inRange }),
    Provider.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    SalonPartner.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    Booking.aggregate([
      { $match: { createdAt: inRange } },
      { $facet: {
        byStatus: [{ $group: { _id: '$status', n: { $sum: 1 } } }],
        money: [{ $group: {
          _id: null,
          gross: { $sum: { $cond: [{ $ne: ['$status', 'cancelled'] }, paise('$amount'), 0] } },
          collectedOnline: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, paise('$amount'), 0] } },
          refunded: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'refunded'] }, paise('$amount'), 0] } },
          payAtSalonCompleted: { $sum: { $cond: [{ $and: [{ $eq: ['$paymentMode', 'pay_at_salon'] }, { $eq: ['$status', 'completed'] }] }, paise('$amount'), 0] } },
        } }],
      } },
    ]),
    Booking.countDocuments({ date: todayStr, status: { $ne: 'cancelled' } }),
    Order.aggregate([
      { $match: { createdAt: inRange, ...realOrder } },
      { $facet: {
        byStatus: [{ $group: { _id: '$status', n: { $sum: 1 } } }],
        money: [{ $group: {
          _id: null,
          gross: { $sum: { $cond: [{ $ne: ['$status', 'cancelled'] }, paise('$total'), 0] } },
          discounts: { $sum: { $cond: [{ $ne: ['$status', 'cancelled'] }, paise('$discount'), 0] } },
          codOutstanding: { $sum: { $cond: [{ $and: [
            { $eq: ['$payment.method', 'cod'] }, { $ne: ['$payment.status', 'paid'] },
            { $not: [{ $in: ['$status', ['cancelled', 'returned', 'refunded']] }] },
          ] }, paise('$total'), 0] } },
        } }],
      } },
    ]),
    Order.aggregate([
      { $match: { 'payment.status': { $in: ['paid', 'refunded', 'partial_refund'] }, 'payment.paidAt': inRange } },
      { $group: { _id: null, p: { $sum: paise('$total') }, n: { $sum: 1 } } },
    ]),
    Order.aggregate([
      { $match: { 'payment.refundedAt': inRange } },
      { $group: { _id: null, p: { $sum: paise('$payment.refundAmount') }, n: { $sum: 1 } } },
    ]),
    PayoutRequest.aggregate([{ $match: { status: { $in: ['pending', 'approved'] } } }, { $group: { _id: '$status', p: { $sum: paise('$amount') }, n: { $sum: 1 } } }]),
    PayoutRequest.aggregate([{ $match: { status: 'paid', paidAt: inRange } }, { $group: { _id: null, p: { $sum: paise('$amount') }, n: { $sum: 1 } } }]),
    Booking.aggregate([{ $match: { createdAt: inRange } }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: '+05:30' } }, n: { $sum: 1 } } }]),
    Order.aggregate([{ $match: { createdAt: inRange, ...realOrder } }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: '+05:30' } }, n: { $sum: 1 } } }]),
    User.aggregate([{ $match: { role: 'user', ...notDeleted, createdAt: inRange } }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: '+05:30' } }, n: { $sum: 1 } } }]),
    Booking.aggregate([
      { $match: { status: 'completed', completedAt: inRange } },
      { $group: { _id: null, n: { $sum: 1 }, value: { $sum: paise('$amount') }, macaw: { $sum: { $ifNull: ['$money.platformSharePaise', 0] } }, partners: { $sum: { $ifNull: ['$money.partnerEarningPaise', 0] } } } },
    ]),
    Order.aggregate([
      { $match: { createdAt: inRange, status: { $nin: ['cancelled', 'returned', 'refunded'] } } },
      { $unwind: '$items' },
      { $group: { _id: '$items.product', name: { $last: '$items.name' }, sold: { $sum: '$items.quantity' }, value: { $sum: paise('$items.subtotal') } } },
      { $sort: { value: -1 } }, { $limit: 10 },
    ]),
    Booking.aggregate([
      { $match: { createdAt: inRange, status: { $ne: 'cancelled' } } },
      { $group: { _id: '$service', booked: { $sum: 1 }, value: { $sum: paise('$amount') } } },
      { $sort: { value: -1 } }, { $limit: 10 },
      { $lookup: { from: 'services', localField: '_id', foreignField: '_id', as: 's' } },
      { $project: { booked: 1, value: 1, name: { $ifNull: [{ $arrayElemAt: ['$s.name', 0] }, 'Removed service'] } } },
    ]),
  ]);

  const pStatus = sumBy(partnersByStatus, 'n');
  const sStatus = sumBy(salonsByStatus, 'n');
  const bStatus = sumBy(bookingAgg[0]?.byStatus || [], 'n');
  const oStatus = sumBy(ordersAgg[0]?.byStatus || [], 'n');
  const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);

  // One entry per IST day in the period.
  const days = [];
  const b = sumBy(trendBookings, 'n'); const o = sumBy(trendOrders, 'n'); const c = sumBy(trendCustomers, 'n');
  for (let d = istDayStart(from); d <= to && days.length <= MAX_DAYS; d = new Date(d.getTime() + 864e5)) {
    const key = istDateString(d);
    days.push({ date: key, bookings: b[key] || 0, orders: o[key] || 0, newCustomers: c[key] || 0 });
  }

  const data = {
    period: { from, to, timezone: 'Asia/Kolkata' },
    customers: { total: customersTotal, new: customersNew, active: customersActive },
    partners: {
      total: sum(pStatus),
      active: (pStatus.active || 0) + (pStatus.approved || 0),
      awaitingApproval: (pStatus.pending || 0) + (pStatus.kyc_pending || 0),
      suspended: pStatus.suspended || 0,
      byStatus: pStatus,
    },
    salons: { total: sum(sStatus), approved: sStatus.approved || 0, awaitingApproval: sStatus.pending || 0 },
    bookings: {
      total: sum(bStatus), today: bookingsToday, byStatus: bStatus,
      open: (bStatus.pending || 0) + (bStatus.confirmed || 0) + (bStatus['in-progress'] || 0) + (bStatus.reached || 0),
      completed: bStatus.completed || 0, cancelled: bStatus.cancelled || 0,
    },
    orders: { total: sum(oStatus), byStatus: oStatus },
    trend: days,
    moneyVisible: showMoney,
  };

  if (showMoney) {
    const bm = bookingAgg[0]?.money?.[0] || {};
    const om = ordersAgg[0]?.money?.[0] || {};
    const pay = sumBy(payoutAgg, 'p');
    data.money = {
      currency: 'INR',
      bookings: {
        grossValue: rupees(bm.gross),
        collectedOnline: rupees(bm.collectedOnline),
        payAtSalonCompleted: rupees(bm.payAtSalonCompleted),
        refunded: rupees(bm.refunded),
        completed: bookingEarned[0]?.n || 0,
        completedValue: rupees(bookingEarned[0]?.value),
        macawShare: rupees(bookingEarned[0]?.macaw),
        partnerEarnings: rupees(bookingEarned[0]?.partners),
      },
      orders: {
        grossValue: rupees(om.gross),
        collected: rupees(orderCollected[0]?.p),
        cashOnDeliveryOutstanding: rupees(om.codOutstanding),
        refunded: rupees(orderRefunds[0]?.p),
        discounts: rupees(om.discounts),
      },
      payouts: {
        paid: rupees(payoutPaid[0]?.p),
        awaitingApproval: rupees(pay.pending),
        approvedNotPaid: rupees(pay.approved),
      },
    };
  }

  data.top = {
    products: topProducts.map((x) => ({ name: x.name, sold: x.sold, ...(showMoney ? { value: rupees(x.value) } : {}) })),
    services: topServices.map((x) => ({ name: x.name, booked: x.booked, ...(showMoney ? { value: rupees(x.value) } : {}) })),
  };

  data.definitions = {
    customers: 'Accounts with the customer role, deleted accounts excluded. New = created in the period. Active = signed in during the period.',
    partners: 'Service partner profiles by status, all time. Awaiting approval = pending or KYC pending.',
    salons: 'Salon partner applications by status, all time.',
    bookings: 'Service bookings created in the period. Today = bookings scheduled for today (IST), cancelled excluded.',
    orders: 'Shop orders created in the period. Online orders whose payment was cancelled or failed are not counted.',
    bookingGross: 'Sum of booking amounts created in the period, cancelled bookings excluded. Not money received.',
    bookingCollected: 'Booking amounts marked paid online (Razorpay verified), for bookings created in the period.',
    bookingPayAtSalon: 'Completed bookings paid after the visit. The partner collects this money.',
    macawShare: "Macaw's commission on bookings completed in the period, fixed when each booking was made.",
    partnerEarnings: 'What partners earned on bookings completed in the period.',
    orderGross: 'Order totals (after discounts, including delivery) created in the period, cancelled excluded.',
    orderCollected: 'Order totals whose payment was received in the period (paid date), including orders later refunded.',
    orderCod: 'Cash on delivery orders in the period not yet marked paid and not cancelled or returned.',
    orderRefunded: 'Refund amounts recorded in the period.',
    payouts: 'Seller payouts marked paid in the period; awaiting and approved are current totals.',
  };

  return ApiResponse.success(res, { data });
});

module.exports = { getOverview, parseRange };
