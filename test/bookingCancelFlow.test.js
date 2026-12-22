/**
 * Cancelling home visits from either side, over HTTP with a real database.
 *
 *   PARTNER_TEST_MONGO_URI=mongodb://127.0.0.1:27095/cancel_flow node --test test/bookingCancelFlow.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const express = require('express');

const MONGO = process.env.PARTNER_TEST_MONGO_URI;

test('cancel rules and fees', { skip: !MONGO && 'set PARTNER_TEST_MONGO_URI to run', timeout: 60000 }, async (t) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-cancel';
  process.env.ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || 'test-admin-secret-cancel';
  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();

  const routes = require('../src/routes');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const User = require('../src/models/User');
  const Category = require('../src/models/Category');
  const Service = require('../src/models/Service');
  const Provider = require('../src/models/Provider');
  const Booking = require('../src/models/Booking');
  const PartnerLedgerEntry = require('../src/models/PartnerLedgerEntry');
  const { Notif } = require('../src/services/notifications');
  for (const k of Object.keys(Notif)) Notif[k] = async () => {};

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use('/api/v1', routes);
  app.use(errorHandler);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => {
    server.closeAllConnections?.();
    server.close();
    await mongoose.connection.db.dropDatabase();
    await mongoose.disconnect();
  });
  let ip = 10;
  const call = async (method, path, token, body) => {
    const r = await fetch(base + path, {
      signal: AbortSignal.timeout(15000), method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Forwarded-For': `10.3.0.${ip++ % 250}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json() };
  };

  const admin = await User.create({ firstName: 'A', lastName: 'D', email: 'admin@example.test', password: 'Str0ngPass99', role: 'superadmin' });
  const customer = await User.create({ firstName: 'Cu', lastName: 'Stomer', email: 'cust@example.test', phone: '+919800000001', password: 'Str0ngPass99' });
  const stranger = await User.create({ firstName: 'St', lastName: 'Ranger', email: 'str@example.test', phone: '+919800000003', password: 'Str0ngPass99' });
  const partnerUser = await User.create({ firstName: 'Pa', lastName: 'Rtner', email: 'partner@example.test', phone: '+919800000002', password: 'Str0ngPass99', role: 'provider' });
  const custT = customer.getSignedToken();
  const strangerT = stranger.getSignedToken();
  const partnerT = partnerUser.getSignedToken();
  const category = await Category.create({ name: 'Hair', slug: 'hair', createdBy: admin._id });
  const service = await Service.create({ name: 'Haircut', description: 'A haircut.', category: category._id, provider: admin._id, price: 500, duration: 30, status: 'active', isActive: true });
  const provider = await Provider.create({ user: partnerUser._id, displayName: 'Pat Partner', status: 'active', servicesOffered: [service._id] });

  let day = 1;
  const book = (extra = {}) => Booking.create({
    user: customer._id, service: service._id, provider: provider._id,
    services: [{ service: service._id, quantity: 1, unitPrice: 500, duration: 30 }],
    date: `2030-02-${String(day++).padStart(2, '0')}`, time: '10:00 AM', amount: 500,
    serviceMode: 'home', bookingType: 'scheduled', status: 'confirmed', acceptedAt: new Date(),
    paymentMode: 'pay_at_salon', paymentStatus: 'pending', ...extra,
  });

  // ── Scheduled, not set off: free for the customer.
  let b = await book();
  let r = await call('GET', `/bookings/${b._id}/cancel-terms`, custT);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.feePaise, 0);
  r = await call('GET', `/bookings/${b._id}/cancel-terms`, strangerT);
  assert.equal(r.status, 404, 'someone else cannot read it');
  r = await call('PUT', `/bookings/${b._id}/cancel`, custT, { reason: 'Changed my plans' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.status, 'cancelled');
  assert.equal(r.body.data.cancellationFeePaise, 0);
  assert.equal(r.body.data.cancelReason, 'Changed my plans');

  // ── On the way: the customer must agree to the ₹10 first.
  b = await book({ status: 'in-progress', onTheWayAt: new Date() });
  r = await call('GET', `/bookings/${b._id}/cancel-terms`, custT);
  assert.equal(r.body.data.feePaise, 1000);
  r = await call('PUT', `/bookings/${b._id}/cancel`, custT, { reason: 'Booked by mistake' });
  assert.equal(r.status, 409, 'not charged without seeing the fee');
  assert.equal((await Booking.findById(b._id)).status, 'in-progress');
  r = await call('PUT', `/bookings/${b._id}/cancel`, custT, { reason: 'Booked by mistake', acceptFeePaise: 1000 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.cancellationFeePaise, 1000);
  assert.equal(r.body.data.cancellationFeeBy, 'customer');
  assert.equal((await User.findById(customer._id)).cancellationDuesPaise, 1000, 'pay-after: kept on the account');

  // ── Paid online and at the door: refund is the amount less the fee.
  b = await book({ status: 'reached', paymentMode: 'pay_online', paymentStatus: 'paid' });
  r = await call('PUT', `/bookings/${b._id}/cancel`, custT, { reason: 'Other reason', acceptFeePaise: 1000 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.refundStatus, 'pending');
  assert.equal(r.body.data.refundAmountPaise, 49000);
  assert.equal((await User.findById(customer._id)).cancellationDuesPaise, 1000, 'online fee is not added to dues');

  // ── Instant: free in the first 2 minutes after acceptance, then the fee.
  b = await book({ bookingType: 'instant', acceptedAt: new Date(Date.now() - 60000) });
  r = await call('GET', `/bookings/${b._id}/cancel-terms`, custT);
  assert.equal(r.body.data.feePaise, 0);
  assert.ok(r.body.data.freeUntil);
  b = await book({ bookingType: 'instant', acceptedAt: new Date(Date.now() - 5 * 60000) });
  r = await call('GET', `/bookings/${b._id}/cancel-terms`, custT);
  assert.equal(r.body.data.feePaise, 1000);

  // ── Started: nobody can cancel in the app.
  b = await book({ status: 'reached', serviceStartedAt: new Date() });
  r = await call('PUT', `/bookings/${b._id}/cancel`, custT, { reason: 'x', acceptFeePaise: 1000 });
  assert.equal(r.status, 400);
  r = await call('PUT', `/bookings/${b._id}/partner-cancel`, partnerT, { reason: 'x', acceptFeePaise: 1000 });
  assert.equal(r.status, 400);

  // ── Partner, before setting off: free, and the booking looks for someone else.
  b = await book();
  r = await call('GET', `/bookings/${b._id}/cancel-terms`, partnerT);
  assert.equal(r.status, 200);
  assert.equal(r.body.data.feePaise, 0);
  r = await call('PUT', `/bookings/${b._id}/partner-cancel`, partnerT, { reason: 'Personal emergency' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let after = await Booking.findById(b._id).select('+partnerCancels +declinedBy').lean();
  assert.equal(after.status, 'pending');
  assert.equal(after.provider, null);
  assert.equal(after.declinedBy.map(String).includes(String(provider._id)), true);
  assert.equal(after.partnerCancels[0].reason, 'Personal emergency');
  // The customer is told someone dropped out, not why.
  const mine = (await call('GET', '/bookings', custT)).body.data.find((x) => x._id === String(b._id));
  assert.equal(mine.partnerDroppedOut, true);
  assert.equal(mine.partnerCancels, undefined);
  assert.equal(await PartnerLedgerEntry.countDocuments({ provider: provider._id }), 0);

  // ── Partner, on the way: ₹10 from their balance, once.
  b = await book({ status: 'in-progress', onTheWayAt: new Date() });
  r = await call('PUT', `/bookings/${b._id}/partner-cancel`, partnerT, { reason: 'Vehicle or travel problem' });
  assert.equal(r.status, 409);
  r = await call('PUT', `/bookings/${b._id}/partner-cancel`, partnerT, { reason: 'Vehicle or travel problem', acceptFeePaise: 1000 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const rows = await PartnerLedgerEntry.find({ provider: provider._id }).lean();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'cancel_fee');
  assert.equal(rows[0].amountPaise, -1000);
  assert.equal((await Provider.findById(provider._id).lean()).money.balancePaise, -1000);
  after = await Booking.findById(b._id).lean();
  assert.equal(after.status, 'pending');
  r = await call('PUT', `/bookings/${b._id}/partner-cancel`, partnerT, { reason: 'again', acceptFeePaise: 1000 });
  assert.equal(r.status, 404, 'no longer theirs');

  // ── Another partner nearby is asked when one drops out; the one who dropped is not.
  const asked = [];
  Notif.newBookingRequest = async (userId) => { asked.push(String(userId)); };
  const otherUser = await User.create({ firstName: 'Ot', lastName: 'Her', email: 'other@example.test', phone: '+919800000004', password: 'Str0ngPass99', role: 'provider' });
  const near = { type: 'Point', coordinates: [76.27, 32.1] };
  await Provider.create({ user: otherUser._id, displayName: 'Other', status: 'active', isOnline: true, isAvailable: true, servicesOffered: [service._id], location: near });
  await Provider.updateOne({ _id: provider._id }, { $set: { isOnline: true, isAvailable: true, location: near } });
  b = await book({ userLocation: near });
  r = await call('PUT', `/bookings/${b._id}/partner-cancel`, partnerT, { reason: 'x' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  for (let i = 0; i < 40 && !asked.length; i++) await new Promise((d) => setTimeout(d, 50));
  assert.deepEqual(asked, [String(otherUser._id)]);

  // ── The ₹10 a pay-after customer owes goes on the next booking, only if shown.
  const provOf = async (id) => Booking.findById(id).select('+money').lean();
  const order = (extra) => call('POST', '/bookings', custT, {
    services: [{ serviceId: String(service._id), quantity: 1 }], bookingType: 'scheduled',
    date: new Date(Date.now() + 864e5 * 2).toISOString().slice(0, 10), serviceMode: 'home', paymentMode: 'pay_at_salon',
    homeAddress: 'Flat 1, Kangra', userLat: 32.1, userLng: 76.27, ...extra,
  });
  r = await call('GET', '/bookings/dues', custT);
  assert.equal(r.body.data.duesPaise, 1000);
  r = await order({ time: '10:00 AM' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.data.amount, 500, 'not shown, not charged');
  r = await order({ time: '1:00 PM', acceptDuesPaise: 1000 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.data.amount, 510);
  const next = r.body.data._id;
  let m = (await provOf(next)).money;
  assert.equal(m.partnerEarningPaise, 50000, 'the partner still earns the same');
  assert.equal(m.platformSharePaise, 1000);
  assert.equal((await User.findById(customer._id)).cancellationDuesPaise, 0);
  // Cancelled for free before paying: owed again, once.
  r = await call('PUT', `/bookings/${next}/cancel`, custT, { reason: 'x' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await User.findById(customer._id)).cancellationDuesPaise, 1000);
  // Paid online with the fee in it, then cancelled free: the fee is kept, the rest goes back.
  r = await order({ time: '4:00 PM', acceptDuesPaise: 1000, paymentMode: 'pay_online' });
  assert.equal(r.body.data.amount, 510);
  await Booking.updateOne({ _id: r.body.data._id }, { $set: { paymentStatus: 'paid', awaitingPayment: false } });
  r = await call('PUT', `/bookings/${r.body.data._id}/cancel`, custT, { reason: 'x' });
  assert.equal(r.body.data.refundAmountPaise, 50000);
  assert.equal((await User.findById(customer._id)).cancellationDuesPaise, 0);
  // Done and paid in cash: the partner collected the ₹10, so it comes off their balance.
  await User.updateOne({ _id: customer._id }, { $set: { cancellationDuesPaise: 1000 } });
  r = await order({ time: '6:00 PM', acceptDuesPaise: 1000 });
  await Booking.updateOne({ _id: r.body.data._id }, { $set: { status: 'completed', provider: provider._id } });
  await require('../src/services/partnerMoney').settleCompletedBooking(r.body.data._id);
  assert.equal((await Provider.findById(provider._id).lean()).money.balancePaise, -2000);
});
