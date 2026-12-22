/**
 * Partner money and booking safeguards, end to end over HTTP with a real database.
 *
 *   PARTNER_TEST_MONGO_URI=mongodb://127.0.0.1:27095/partner_money node --test test/partnerMoney.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const express = require('express');

const MONGO = process.env.PARTNER_TEST_MONGO_URI;

test('partner money and booking safeguards', { skip: !MONGO && 'set PARTNER_TEST_MONGO_URI to run', timeout: 90000 }, async (t) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-partner-money';
  process.env.ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || 'test-admin-secret-partner-money';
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
  const PlatformSetting = require('../src/models/PlatformSetting');
  const money = require('../src/services/partnerMoney');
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
    if (process.env.DEBUG_PM) console.error('->', method, path);
    const r = await fetch(base + path, {
      signal: AbortSignal.timeout(15000),
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Forwarded-For': `10.2.${Math.floor(ip / 250)}.${ip++ % 250}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json() };
  };

  // People
  const owner = await User.create({ firstName: 'O', lastName: 'W', email: 'owner@example.test', password: 'Str0ngPass99', role: 'superadmin' });
  const owner2 = await User.create({ firstName: 'T', lastName: 'W', email: 'owner2@example.test', password: 'Str0ngPass99', role: 'superadmin' });
  const owner3 = await User.create({ firstName: 'R', lastName: 'W', email: 'owner3@example.test', password: 'Str0ngPass99', role: 'superadmin' });
  const customer = await User.create({ firstName: 'Cu', lastName: 'Stomer', email: 'cust@example.test', phone: '+919800000001', password: 'Str0ngPass99' });
  const partnerUser = await User.create({ firstName: 'Pa', lastName: 'Rtner', email: 'partner@example.test', phone: '+919800000002', password: 'Str0ngPass99', role: 'provider' });
  const [ownerT, owner2T, owner3T] = [owner, owner2, owner3].map((u) => u.getAdminToken());
  const custT = customer.getSignedToken();
  const partnerT = partnerUser.getSignedToken();

  const category = await Category.create({ name: 'Hair', slug: 'hair', createdBy: owner._id });
  const service = await Service.create({ name: 'Haircut', description: 'A haircut.', category: category._id, provider: owner._id, price: 1000, duration: 60, status: 'active', isActive: true });
  const provider = await Provider.create({ user: partnerUser._id, displayName: 'Pat Partner', status: 'active', servicesOffered: [service._id], bankDetails: { accountHolderName: 'Pat', bankName: 'SBI', accountNumber: '123456789012', ifscCode: 'SBIN0000001', verified: true } });

  // ── The Macaw share is admin-only, never shown to customers.
  let r = await call('PUT', `/services/admin/${service._id}`, ownerT, { commissionPercent: 20 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.commissionPercent, 20);
  r = await call('PUT', `/services/admin/${service._id}`, ownerT, { commissionPercent: 140 });
  assert.equal(r.status, 400);
  const publicService = await fetch(`${base}/services/${service._id}`).then((x) => x.json());
  assert.equal(JSON.stringify(publicService).includes('commissionPercent'), false);

  // Bookings are inserted the way createBooking stores them.
  let day = 7;
  const makeBooking = async (extra = {}) => {
    const split = await money.computeSplit([{ serviceId: service._id, unitPrice: 1000, quantity: 1 }], 1000);
    return Booking.create({
      user: customer._id, service: service._id,
      services: [{ service: service._id, quantity: 1, unitPrice: 1000, duration: 60 }],
      date: `2030-01-${String(day++).padStart(2, '0')}`, time: '10:00', amount: 1000,
      serviceMode: 'salon', status: 'pending', paymentMode: 'pay_at_salon', paymentStatus: 'pending',
      money: { ...split, reservedPaise: 0, settledAs: null },
      ...extra,
    });
  };

  const split = await money.computeSplit([{ serviceId: service._id, unitPrice: 1000, quantity: 1 }], 900);
  assert.deepEqual(split, { grossPaise: 90000, platformSharePaise: 18000, partnerEarningPaise: 72000 }, 'share follows a discount in proportion');

  // ── New partner with nothing held: can't take a pay-after-service job, and doesn't see it.
  const cash1 = await makeBooking();
  r = await call('GET', '/bookings/provider', partnerT);
  assert.equal(r.status, 200);
  assert.equal(r.body.data.some((b) => b._id === String(cash1._id)), false, 'uncovered cash job hidden from the pool');
  r = await call('PUT', `/bookings/${cash1._id}/accept`, partnerT);
  assert.equal(r.status, 403);
  assert.match(r.body.message, /deposit/);
  assert.equal(/commission/i.test(r.body.message), false);

  // ── An unpaid "Pay now" booking is not offered to anyone.
  const unpaid = await makeBooking({ paymentMode: 'pay_online', awaitingPayment: true });
  r = await call('PUT', `/bookings/${unpaid._id}/accept`, partnerT);
  assert.equal(r.status, 404);

  // ── Finance adds a ₹500 deposit: cover 500 ≥ share 200, so the job can be taken.
  r = await call('POST', `/admin/partner-money/partners/${provider._id}/adjustments`, ownerT, { amount: 500, bucket: 'deposit', note: 'Deposit paid at office' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  r = await call('GET', '/bookings/provider', partnerT);
  const pooled = r.body.data.find((b) => b._id === String(cash1._id));
  assert.ok(pooled, 'covered cash job visible');
  assert.equal(pooled.user.phone, undefined, 'customer phone hidden before accepting');
  assert.equal(pooled.user.lastName, undefined);
  assert.equal(pooled.money, undefined);
  assert.equal(pooled.yourEarning, 800);
  assert.equal(pooled.collectFromCustomer, 1000);

  r = await call('PUT', `/bookings/${cash1._id}/accept`, partnerT);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.completionCode, undefined, 'partner never sees the code');
  assert.equal(r.body.data.money, undefined);
  assert.equal(r.body.data.yourEarning, 800);
  let p = await Provider.findById(provider._id).lean();
  assert.equal(p.money.reservedPaise, 20000, 'share reserved at accept');

  // Customer sees the code; partner's accepted job shows the phone.
  r = await call('GET', '/bookings', custT);
  const mine = r.body.data.find((b) => b._id === String(cash1._id));
  assert.match(mine.completionCode, /^\d{4}$/);
  assert.equal(mine.money, undefined);
  const code = mine.completionCode;

  // ── Starting the service needs the code when the setting is on; finishing does not.
  await PlatformSetting.updateOne({ key: 'global' }, { $set: { 'partnerMoney.requireCompletionCode': true } }, { upsert: true });
  r = await call('PUT', `/bookings/${cash1._id}/provider-status`, partnerT, { status: 'in-progress', startCode: '' });
  assert.equal(r.status, 400, 'no code, no start');
  r = await call('PUT', `/bookings/${cash1._id}/provider-status`, partnerT, { status: 'in-progress', startCode: '0000' === code ? '1111' : '0000' });
  assert.equal(r.status, 400);
  r = await call('PUT', `/bookings/${cash1._id}/provider-status`, partnerT, { status: 'in-progress', startCode: code });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const startedJob = await Booking.findById(cash1._id).lean();
  assert.ok(startedJob.serviceStartedAt, 'start time recorded for the countdown');
  assert.ok(startedJob.serviceMinutes > 0, 'service length recorded for the countdown');
  r = await call('GET', '/bookings', custT);
  assert.equal(r.body.data.find((b) => b._id === String(cash1._id)).completionCode, undefined, 'code hidden once started');
  r = await call('PUT', `/bookings/${cash1._id}/provider-status`, partnerT, { status: 'completed' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  p = await Provider.findById(provider._id).lean();
  assert.equal(p.money.balancePaise, -20000, 'cash job: Macaw share becomes dues');
  assert.equal(p.money.reservedPaise, 0, 'cover released');
  assert.equal(await money.settleCompletedBooking(cash1._id), 'cash', 'settling twice does nothing');
  assert.equal(await PartnerLedgerEntry.countDocuments({ booking: cash1._id }), 1);

  // ── Partner view: dues, no commission wording anywhere.
  r = await call('GET', '/providers/money', partnerT);
  assert.equal(r.status, 200);
  assert.equal(r.body.data.summary.duesToPay, 200);
  assert.equal(r.body.data.summary.cashJobLimit, 300);
  assert.equal(/commission/i.test(JSON.stringify(r.body)), false);

  // ── Online job: earning credited but held, so no payout yet.
  const online = await makeBooking({ paymentMode: 'pay_online', paymentStatus: 'paid' });
  r = await call('PUT', `/bookings/${online._id}/accept`, partnerT);
  assert.equal(r.status, 200);
  p = await Provider.findById(provider._id).lean();
  assert.equal(p.money.reservedPaise, 0, 'paid job needs no cover');
  const onlineCode = (await Booking.findById(online._id).select('+completionCode').lean()).completionCode;
  await call('PUT', `/bookings/${online._id}/provider-status`, partnerT, { status: 'in-progress' });
  // An older Partner App asks for the code at the end, not at the start.
  assert.equal((await Booking.findById(online._id).lean()).serviceStartedAt, undefined);
  r = await call('GET', '/bookings', custT);
  assert.equal(r.body.data.find((b) => b._id === String(online._id)).completionCode, onlineCode, 'code still shown');
  r = await call('PUT', `/bookings/${online._id}/provider-status`, partnerT, { status: 'completed' });
  assert.equal(r.status, 400, 'older app cannot finish without the code');
  r = await call('PUT', `/bookings/${online._id}/provider-status`, partnerT, { status: 'completed', completionCode: onlineCode });
  assert.equal(r.status, 200);
  p = await Provider.findById(provider._id).lean();
  assert.equal(p.money.balancePaise, -20000 + 80000);
  r = await call('POST', '/admin/partner-money/payouts/generate', ownerT);
  assert.equal(r.body.data.created.length, 0, 'held earnings are not paid out');

  // After the hold: payout of exactly the free balance.
  await PartnerLedgerEntry.collection.updateMany({ type: 'earning' }, { $set: { availableAt: new Date(Date.now() - 1000) } });
  r = await call('POST', '/admin/partner-money/payouts/generate', ownerT);
  assert.equal(r.body.data.created.length, 1);
  assert.equal(r.body.data.created[0].amount, 600);
  const payoutId = r.body.data.created[0].id;
  p = await Provider.findById(provider._id).lean();
  assert.equal(p.money.balancePaise, 0, 'payout taken off the balance at once');
  r = await call('POST', '/admin/partner-money/payouts/generate', ownerT);
  assert.equal(r.body.data.created.length, 0, 'no double payout');

  // Maker-checker: creator can't approve; approver can't mark paid.
  r = await call('POST', `/admin/partner-money/payouts/${payoutId}/approve`, ownerT);
  assert.equal(r.status, 403);
  r = await call('POST', `/admin/partner-money/payouts/${payoutId}/approve`, owner2T);
  assert.equal(r.status, 200);
  r = await call('POST', `/admin/partner-money/payouts/${payoutId}/paid`, owner2T, { reference: 'UTR12345' });
  assert.equal(r.status, 403);
  r = await call('POST', `/admin/partner-money/payouts/${payoutId}/paid`, owner3T, { reference: 'UTR12345' });
  assert.equal(r.status, 200);
  r = await call('POST', `/admin/partner-money/payouts/${payoutId}/cancel`, ownerT, { reason: 'too late' });
  assert.equal(r.status, 409, 'paid payouts cannot be cancelled');

  // ── Old partner withdrew everything: the deposit still covers one cash job, not two.
  const cashA = await makeBooking();
  r = await call('PUT', `/bookings/${cashA._id}/accept`, partnerT);
  assert.equal(r.status, 200);
  p = await Provider.findById(provider._id).lean();
  assert.equal(money.position(p).coverPaise, 50000 - 20000);

  // Partner can't drop it inside the cutoff (move it to start in 1 hour).
  const soon = new Date(Date.now() + 3600e3 + 5.5 * 3600e3);
  await Booking.updateOne({ _id: cashA._id }, { $set: { date: soon.toISOString().slice(0, 10), time: soon.toISOString().slice(11, 16) } });
  r = await call('PUT', `/bookings/${cashA._id}/reject`, partnerT);
  assert.equal(r.status, 400);

  // Customer cancels: cover returned; once started, cancelling needs support.
  r = await call('PUT', `/bookings/${cashA._id}/cancel`, custT, { reason: 'Plans changed' });
  assert.equal(r.status, 200);
  p = await Provider.findById(provider._id).lean();
  assert.equal(p.money.reservedPaise, 0);
  const started = await makeBooking({ status: 'in-progress', provider: provider._id });
  r = await call('PUT', `/bookings/${started._id}/cancel`, custT, {});
  assert.equal(r.status, 400);
  await Booking.deleteOne({ _id: started._id });

  // Paid booking cancelled by the customer goes on the refunds list.
  const paidCancel = await makeBooking({ paymentMode: 'pay_online', paymentStatus: 'paid' });
  r = await call('PUT', `/bookings/${paidCancel._id}/cancel`, custT, {});
  assert.equal(r.status, 200);
  r = await call('GET', '/admin/partner-money/refunds', ownerT);
  assert.equal(r.body.data.some((x) => x.id === String(paidCancel._id)), true);
  r = await call('POST', `/admin/partner-money/refunds/${paidCancel._id}/done`, ownerT, { reference: 'rfnd_123' });
  assert.equal(r.status, 200);

  // ── Admin status changes are checked.
  r = await call('PUT', `/bookings/${cash1._id}/status`, ownerT, { status: 'banana' });
  assert.equal(r.status, 400);
  r = await call('PUT', `/bookings/${cash1._id}/status`, ownerT, { status: 'pending' });
  assert.equal(r.status, 409, 'completed bookings stay completed');

  // ── Customer pays online after a cash settlement (Macaw QR at the door): dues reversed, earning credited.
  const before = (await Provider.findById(provider._id).lean()).money.balancePaise;
  assert.equal(await money.resettleAsOnline(cash1._id), false, 'only when actually paid');
  await Booking.updateOne({ _id: cash1._id }, { $set: { paymentStatus: 'paid' } });
  assert.equal(await money.resettleAsOnline(cash1._id), true);
  assert.equal(await money.resettleAsOnline(cash1._id), false, 'only once');
  const after = (await Provider.findById(provider._id).lean()).money.balancePaise;
  assert.equal(after - before, 20000 + 80000);

  // ── Ledger is append-only.
  const entry = await PartnerLedgerEntry.findOne();
  await assert.rejects(() => PartnerLedgerEntry.updateOne({ _id: entry._id }, { $set: { amountPaise: 1 } }));
  await assert.rejects(() => PartnerLedgerEntry.deleteOne({ _id: entry._id }));

  // ── Totals always equal the ledger.
  const sums = await PartnerLedgerEntry.aggregate([{ $match: { provider: provider._id } }, { $group: { _id: '$bucket', p: { $sum: '$amountPaise' } } }]);
  const byBucket = Object.fromEntries(sums.map((s) => [s._id, s.p]));
  p = await Provider.findById(provider._id).lean();
  assert.equal(p.money.balancePaise, byBucket.balance || 0);
  assert.equal(p.money.depositPaise, byBucket.deposit || 0);

  // ── Changing bank details pauses payouts.
  r = await call('POST', '/providers/bank', partnerT, { accountHolderName: 'Pat', bankName: 'HDFC', accountNumber: '999988887777', ifscCode: 'HDFC0000001' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  p = await Provider.findById(provider._id).lean();
  assert.ok(p.bankDetailsChangedAt);
  assert.equal(p.bankDetails.verified, false);
  await Provider.updateOne({ _id: provider._id }, { $set: { 'bankDetails.verified': true } });
  await money.post(provider._id, { type: 'adjustment', amountPaise: 50000, key: 'adj:test-bank', note: 'test credit' });
  r = await call('POST', '/admin/partner-money/payouts/generate', ownerT);
  assert.equal(r.body.data.created.length, 0);
  assert.match(r.body.data.skipped[0].reason, /changed recently/);

  // ── Razorpay webhook: signed partner payment recorded once; bad signature refused.
  const crypto = require('crypto');
  const { handleRazorpayWebhook } = require('../src/controllers/razorpayWebhookController');
  process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_test';
  const hook = async (event, sign = true) => {
    const raw = Buffer.from(JSON.stringify(event));
    const sig = crypto.createHmac('sha256', sign ? 'whsec_test' : 'nope').update(raw).digest('hex');
    let out;
    await handleRazorpayWebhook({ body: raw, get: () => sig }, { status(c) { this.c = c; return this; }, json(b) { out = { status: this.c || 200, b }; return this; } });
    return out;
  };
  const depBefore = (await Provider.findById(provider._id).lean()).money.depositPaise;
  const ev = { event: 'payment_link.paid', payload: { payment_link: { entity: { id: 'plink_TEST1', amount_paid: 100000, notes: { providerId: String(provider._id), purpose: 'deposit' } } } } };
  assert.equal((await hook(ev, false)).status, 400);
  assert.equal((await hook(ev)).status, 200);
  assert.equal((await hook(ev)).status, 200);
  const depAfter = (await Provider.findById(provider._id).lean()).money.depositPaise;
  assert.equal(depAfter - depBefore, 100000, 'recorded exactly once');
  delete process.env.RAZORPAY_WEBHOOK_SECRET;

  // ── Fixed service code: same for every booking of a customer, guesses limited, changeable.
  r = await call('GET', '/bookings/service-code', custT);
  assert.equal(r.status, 200);
  const fixed = r.body.data.code;
  assert.equal(fixed, code, 'same code as the earlier booking');
  const job = await makeBooking({ paymentMode: 'pay_online', paymentStatus: 'paid' });
  r = await call('PUT', `/bookings/${job._id}/accept`, partnerT);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call('GET', '/bookings', custT);
  assert.equal(r.body.data.find((b) => b._id === String(job._id)).completionCode, fixed);
  const wrong = fixed === '1234' ? '4321' : '1234';
  for (let k = 0; k < 4; k++) {
    r = await call('PUT', `/bookings/${job._id}/provider-status`, partnerT, { status: 'in-progress', startCode: wrong });
    assert.equal(r.status, 400);
  }
  assert.match(r.body.message, /1 try left/);
  r = await call('PUT', `/bookings/${job._id}/provider-status`, partnerT, { status: 'in-progress', startCode: wrong });
  assert.equal(r.status, 429);
  r = await call('PUT', `/bookings/${job._id}/provider-status`, partnerT, { status: 'in-progress', startCode: fixed });
  assert.equal(r.status, 429, 'locked even with the right code');
  // Customer changes the code: the lock clears and only the new code works.
  r = await call('POST', '/bookings/service-code/change', custT);
  const changed = r.body.data.code;
  assert.notEqual(changed, fixed);
  r = await call('PUT', `/bookings/${job._id}/provider-status`, partnerT, { status: 'in-progress', startCode: fixed });
  assert.equal(r.status, 400);
  r = await call('PUT', `/bookings/${job._id}/provider-status`, partnerT, { status: 'in-progress', startCode: changed });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call('PUT', `/bookings/${job._id}/provider-status`, partnerT, { status: 'completed' });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // ── Instant and scheduled home visits.
  const spot = { type: 'Point', coordinates: [76.3, 32.125] };
  await Provider.updateOne({ _id: provider._id }, { $set: { location: spot, locationUpdatedAt: new Date() } });
  const home = (extra) => makeBooking({ serviceMode: 'home', userLocation: spot, homeAddress: 'Kangra', paymentMode: 'pay_online', paymentStatus: 'paid', ...extra });
  const go = (b, status, extra = {}) => call('PUT', `/bookings/${b._id}/provider-status`, partnerT, { status, providerLat: 32.125, providerLng: 76.3, ...extra });
  const tracked = async (b) => (await call('GET', `/bookings/${b._id}/track`, custT)).body.data;
  const later = await home({ bookingType: 'scheduled' });
  r = await call('PUT', `/bookings/${later._id}/accept`, partnerT);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await tracked(later)).providerLocation, null, 'scheduled: location stays private until they set off');

  const now = await home({ bookingType: 'instant' });
  r = await call('PUT', `/bookings/${now._id}/accept`, partnerT);
  assert.equal(r.status, 200, 'a scheduled booking does not block an instant one: ' + JSON.stringify(r.body));
  assert.ok((await tracked(now)).providerLocation, 'instant: on the way as soon as it is accepted');
  assert.deepEqual((await tracked(now)).customerLocation, { lat: 32.125, lng: 76.3 }, 'the map needs the door too');
  // The road is for the two people on the booking, and only during the trip.
  const roadOf = (b, who) => call('GET', `/bookings/${b._id}/route`, who);
  assert.equal((await roadOf(now, custT)).status, 200);
  assert.equal((await roadOf(now, partnerT)).status, 200);
  assert.equal((await roadOf(now, ownerT)).status, 404, 'nobody else');
  assert.equal((await roadOf(later, custT)).body.data ?? null, null, 'not before setting off');
  assert.equal((await go(later, 'in-progress')).status, 409, "can't set off for another booking meanwhile");
  const another = await home({ bookingType: 'instant' });
  r = await call('PUT', `/bookings/${another._id}/accept`, partnerT);
  assert.equal(r.status, 409, 'one live booking at a time');

  r = await go(now, 'reached', { startCode: changed });
  assert.equal(r.status, 200, 'instant goes from accepted to started with the code: ' + JSON.stringify(r.body));
  assert.equal((await go(now, 'completed')).status, 200);

  assert.equal((await go(later, 'in-progress')).status, 200);
  assert.ok((await tracked(later)).providerLocation, 'scheduled: shared once they set off');
  assert.equal((await go(later, 'reached', { startCode: changed })).status, 200);
  assert.equal((await tracked(later)).providerLocation, null, 'not shared after the start');
});
