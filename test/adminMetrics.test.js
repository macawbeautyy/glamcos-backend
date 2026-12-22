/**
 * Dashboard overview figures are counted correctly and money is hidden
 * from roles without finance or reports access.
 *
 *   ADMIN_TEST_MONGO_URI=mongodb://127.0.0.1:27095/admin_metrics node --test test/adminMetrics.test.js
 * Uses its own database, dropped at the start and end of the run.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const MONGO = process.env.ADMIN_TEST_MONGO_URI && process.env.ADMIN_TEST_MONGO_URI.replace(/\/[^/]*$/, '/admin_metrics');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret';
process.env.RATE_LIMIT_MAX = '100000';

test('admin dashboard overview', { skip: !MONGO && 'set ADMIN_TEST_MONGO_URI to run' }, async (t) => {
  const mongoose = require('mongoose');
  const express = require('express');
  const routes = require('../src/routes');
  const { errorHandler } = require('../src/middleware/errorHandler');
  const User = require('../src/models/User');
  const AdminRole = require('../src/models/AdminRole');

  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use('/api/v1', routes);
  app.use(errorHandler);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  t.after(async () => {
    server.close();
    await mongoose.connection.db.dropDatabase();
    await mongoose.disconnect();
  });

  let ip = 10;
  const call = async (path, token) => {
    const r = await fetch(base + path, { headers: { Authorization: `Bearer ${token}`, 'X-Forwarded-For': `10.1.0.${ip++}` } });
    return { status: r.status, body: await r.json() };
  };

  const owner = await User.create({ firstName: 'O', lastName: 'W', email: 'owner@example.test', password: 'Str0ngPass99', role: 'superadmin' });
  const support = await AdminRole.create({ name: 'Support only', permissions: ['dashboard.view', 'customers.view'], scope: 'all' });
  const agent = await User.create({ firstName: 'S', lastName: 'A', email: 'agent@example.test', password: 'Str0ngPass99', role: 'admin', adminRole: support._id });
  const ownerToken = owner.getAdminToken();
  const agentToken = agent.getAdminToken();

  // Known data, inserted directly so the figures are predictable.
  const now = new Date();
  const old = new Date(now.getTime() - 90 * 864e5);
  const id = () => new mongoose.Types.ObjectId();
  const db = mongoose.connection.db;
  await db.collection('users').insertMany([
    { role: 'user', email: 'a@x.test', createdAt: now, lastLogin: now },
    { role: 'user', email: 'b@x.test', createdAt: old },
    { role: 'user', email: 'c@x.test', createdAt: now, isDeleted: true },
  ]);
  await db.collection('bookings').insertMany([
    { user: id(), service: id(), date: '2026-12-20', time: '10:00', amount: 499.5, status: 'completed', paymentStatus: 'paid', paymentMode: 'pay_online', createdAt: now },
    { user: id(), service: id(), date: '2026-12-20', time: '11:00', amount: 300, status: 'completed', paymentStatus: 'pending', paymentMode: 'pay_at_salon', createdAt: now },
    { user: id(), service: id(), date: '2026-12-20', time: '12:00', amount: 1000, status: 'cancelled', paymentStatus: 'refunded', paymentMode: 'pay_online', createdAt: now },
    { user: id(), service: id(), date: '2026-01-01', time: '12:00', amount: 5000, status: 'completed', paymentStatus: 'paid', paymentMode: 'pay_online', createdAt: old },
  ]);
  await db.collection('orders').insertMany([
    { orderNumber: 'T0', total: 1180, discount: 20, status: 'delivered', payment: { method: 'razorpay', status: 'paid', paidAt: now }, createdAt: now },
    { orderNumber: 'T1', total: 250, discount: 0, status: 'placed', payment: { method: 'cod', status: 'pending' }, createdAt: now },
    // A cancelled online payment never became an order: not counted anywhere.
    { orderNumber: 'T2', total: 999, discount: 0, status: 'cancelled', payment: { method: 'razorpay', status: 'failed' }, createdAt: now },
    { orderNumber: 'T3', total: 400, discount: 0, status: 'refunded', payment: { method: 'razorpay', status: 'refunded', paidAt: now, refundedAt: now, refundAmount: 400 }, createdAt: now },
  ]);
  await db.collection('payoutrequests').insertMany([
    { requestNumber: 'P1', seller: id(), amount: 700, status: 'paid', paidAt: now, createdAt: now },
    { requestNumber: 'P2', seller: id(), amount: 150, status: 'pending', createdAt: now },
  ]);

  await t.test('Super Admin sees counts and money, each kept apart', async () => {
    const r = await call('/admin/metrics/overview', ownerToken);
    assert.equal(r.status, 200);
    const d = r.body.data;
    assert.deepEqual(d.customers, { total: 2, new: 1, active: 1 });
    assert.equal(d.bookings.total, 3);
    assert.equal(d.bookings.cancelled, 1);
    assert.equal(d.orders.total, 3, 'failed online payment not counted');
    assert.equal(d.money.bookings.grossValue, 799.5);
    assert.equal(d.money.bookings.collectedOnline, 499.5);
    assert.equal(d.money.bookings.payAtSalonCompleted, 300);
    assert.equal(d.money.bookings.refunded, 1000);
    assert.equal(d.money.orders.grossValue, 1830, 'refunded order still has gross value');
    assert.equal(d.money.orders.collected, 1580);
    assert.equal(d.money.orders.cashOnDeliveryOutstanding, 250);
    assert.equal(d.money.orders.refunded, 400);
    assert.equal(d.money.payouts.paid, 700);
    assert.equal(d.money.payouts.awaitingApproval, 150);
    assert.ok(d.definitions.macawShare);
    assert.equal(d.trend.length, 30);
    assert.equal(d.trend.reduce((a, x) => a + x.bookings, 0), 3);
  });

  await t.test('a role without finance access gets counts only', async () => {
    const r = await call('/admin/metrics/overview', agentToken);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.moneyVisible, false);
    assert.equal(r.body.data.money, undefined);
    assert.equal(r.body.data.customers.total, 2);
  });

  await t.test('a wider period includes older records; bad dates are refused', async () => {
    const from = new Date(Date.now() - 120 * 864e5).toISOString();
    const r = await call(`/admin/metrics/overview?from=${from}`, ownerToken);
    assert.equal(r.body.data.bookings.total, 4);
    assert.equal(r.body.data.money.bookings.collectedOnline, 5499.5);
    assert.equal((await call('/admin/metrics/overview?from=nope', ownerToken)).status, 400);
    const tooLong = new Date(Date.now() - 800 * 864e5).toISOString();
    assert.equal((await call(`/admin/metrics/overview?from=${tooLong}`, ownerToken)).status, 400);
  });
});
