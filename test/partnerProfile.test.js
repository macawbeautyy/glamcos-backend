/**
 * What a partner sees about themselves: name, counts, today, earnings, stars.
 *
 *   PARTNER_TEST_MONGO_URI=mongodb://127.0.0.1:27095/partner_profile node --test test/partnerProfile.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const express = require('express');

const MONGO = process.env.PARTNER_TEST_MONGO_URI;

test('partner profile, day and stars', { skip: !MONGO && 'set PARTNER_TEST_MONGO_URI to run', timeout: 60000 }, async (t) => {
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
  const partnerUser = await User.create({ firstName: 'Pa', lastName: 'Rtner', email: 'partner@example.test', phone: '+919800000002', password: 'Str0ngPass99', role: 'provider' });
  const custT = customer.getSignedToken();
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

  const { nowIST } = require('../src/services/salonSlots');
  const today = nowIST().date;
  const now = new Date();
  await book({ date: today, time: '4:00 PM' });
  const done = await book({ date: today, time: '9:00 AM', status: 'completed', completedAt: now });
  const other = await book({ status: 'completed', completedAt: now });
  await book({ date: today, status: 'cancelled' });

  // Today: by appointment date, earliest first; the money is from jobs finished today.
  let r = await call('GET', '/providers/dashboard', partnerT);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.today.bookings.map((b) => b.time), ['9:00 AM', '4:00 PM']);
  assert.equal(r.body.data.today.count, 2);
  assert.equal(r.body.data.today.revenue, 1000);
  r = await call('GET', '/providers/earnings?period=week', partnerT);
  assert.deepEqual(r.body.data.chartData, [{ date: today, revenue: 1000, bookings: 2 }]);

  // Name, bio and city are saved; nothing else can be set this way.
  r = await call('PUT', '/providers/me', partnerT, { displayName: ' Pat P ', bio: 'Hair', city: 'Noida', rating: 5, status: 'pending' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call('PUT', '/providers/me', partnerT, { displayName: '  ' });
  assert.equal(r.status, 400);
  r = await call('PUT', '/providers/me', custT, { displayName: 'x' });
  assert.ok(r.status >= 400, 'customers cannot');
  r = await call('GET', '/providers/me', partnerT);
  assert.equal(r.body.data.displayName, 'Pat P');
  assert.equal(r.body.data.city, 'Noida');
  assert.equal(r.body.data.rating, 0);
  assert.equal(r.body.data.status, 'active');
  assert.equal(r.body.data.totalBookings, 3);
  assert.equal(r.body.data.completedCount, 2);

  // Stars follow the reviews.
  await call('POST', `/bookings/${done._id}/review`, custT, { rating: 5, comment: 'Lovely' });
  await call('POST', `/bookings/${other._id}/review`, custT, { rating: 4 });
  r = await call('GET', '/providers/me', partnerT);
  assert.equal(r.body.data.rating, 4.5);
  assert.equal(r.body.data.totalReviews, 2);
  assert.equal(r.body.data.reviewCount, 2); // Partner App 1.0.x
});
